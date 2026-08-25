import type { ElementHandle, Page } from "playwright";

export interface MarketCardButton {
  label: string;
  odds: string;
  // ⚠️ NOT reliably unique — BetPawa reuses the same data-test-id across
  // every line of an Over/Under card (e.g. "odd-5000-5002" appears on
  // Under 0.5, 1.5, 2.5, 3.5, 4.5 and 5.5 alike, seen live 2026-08-25).
  // Kept here for logging/debugging only — clicking must go through
  // getMarketCardButtonHandle (label-scoped within the correct card), never
  // a page-wide `[data-test-id="..."]` locator built from this field.
  dataTestId: string;
}

/**
 * Finds the exact market card matching `headingText` (verified 2026-08-16 via
 * src/cli/reconBetSlip.ts against a real BetPawa match page) and returns all
 * of its selection buttons. The match page has many similarly-labelled cards
 * (e.g. "Over/Under | Full Time" vs "Over/Under | Arsenal FC | Full Time",
 * "Double Chance | Full Time" vs "Double Chance and Both Teams To Score |
 * Full Time") — exact heading text match plus walking up to the SMALLEST
 * ancestor containing events-odds buttons is what keeps this scoped to the
 * right card instead of a combo market or a team-specific variant.
 */
export async function findMarketCardButtons(page: Page, headingText: string): Promise<MarketCardButton[] | null> {
  return page.evaluate((wantedHeading) => {
    const all = Array.from(document.querySelectorAll("*"));
    const heading = all.find((el) => el.textContent?.trim() === wantedHeading && el.children.length <= 1);
    if (!heading) return null;

    let node: Element | null = heading;
    while (node && node !== document.body) {
      const buttons = node.querySelectorAll('[data-test-class="events-odds event-odds"]');
      if (buttons.length > 0) {
        return Array.from(buttons).map((b) => ({
          label: b.querySelector('[class*="_label_"]')?.textContent ?? "",
          odds: b.querySelector('[class*="_odds_"]')?.textContent ?? "",
          dataTestId: b.getAttribute("data-test-id") ?? "",
        }));
      }
      node = node.parentElement;
    }
    return null;
  }, headingText);
}

/**
 * Same card-scoping walk as findMarketCardButtons, but returns a live
 * ElementHandle for the one button matching `wantedLabel`, re-queried fresh
 * at click time — necessary because data-test-id alone can't disambiguate
 * an Over/Under card's lines (see the comment on MarketCardButton), so the
 * click must go through the same label-within-card logic that identified
 * the right button in the first place, not a bare attribute selector.
 */
export async function getMarketCardButtonHandle(
  page: Page,
  headingText: string,
  wantedLabel: string,
): Promise<ElementHandle<Element> | null> {
  const handle = await page.evaluateHandle(
    (args: { wantedHeading: string; wantedLabel: string }) => {
      const { wantedHeading, wantedLabel } = args;
      const all = Array.from(document.querySelectorAll("*"));
      const heading = all.find((el) => el.textContent?.trim() === wantedHeading && el.children.length <= 1);
      if (!heading) return null;

      let node: Element | null = heading;
      while (node && node !== document.body) {
        const buttons = node.querySelectorAll('[data-test-class="events-odds event-odds"]');
        if (buttons.length > 0) {
          return (
            Array.from(buttons).find(
              (b) => (b.querySelector('[class*="_label_"]')?.textContent ?? "") === wantedLabel,
            ) ?? null
          );
        }
        node = node.parentElement;
      }
      return null;
    },
    { wantedHeading: headingText, wantedLabel },
  );

  const element = handle.asElement();
  if (!element) {
    await handle.dispose();
    return null;
  }
  return element as ElementHandle<Element>;
}
