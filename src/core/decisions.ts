/**
 * The rule "this decision waits on the person", for every reader of a board: the page marks such a
 * decision's tile when its ask is missing, and a program that shows the board elsewhere (a desktop
 * app) finds the same cards with the same rule. Pure functions over the board's data, with no
 * import: the page bundles this file as it is (src/server/page.ts lists it among the sources it
 * shares with the core).
 */

/** What the rule reads of a board: its columns in their order, from board.json or from the page's payload. */
export interface ColumnsInOrder {
  columns: ReadonlyArray<{ id: string }>;
}

/**
 * What the rule reads of a card: its type, its column, whether it is archived, and the person's
 * answer, as the core reads a card (`fields.decided`) or as the page's payload carries it
 * (`decided: true`).
 */
export interface DecisionCard {
  type: string;
  column: string;
  archived?: string | undefined;
  decided?: boolean | undefined;
  fields?: Readonly<Record<string, unknown>> | undefined;
}

/** The board's last column (Done, on a board `init` made), where a card's work is over. */
export function lastColumnOf(board: ColumnsInOrder): string | undefined {
  return board.columns[board.columns.length - 1]?.id;
}

/**
 * A decision that still waits on the person: a card of the type `decision` that is not decided (no
 * `decided: true`, no `fields.decided` that is set), not archived, and not in the board's last column.
 */
export function waitsForDecision(card: DecisionCard, board: ColumnsInOrder): boolean {
  return card.type === "decision" && !isDecided(card) && card.archived === undefined && card.column !== lastColumnOf(board);
}

/** The person's answer is written: as the page's payload says it, or in the card's fields (null and "" are no answer). */
function isDecided(card: DecisionCard): boolean {
  if (card.decided === true) return true;
  const decided = card.fields?.["decided"];
  return decided !== undefined && decided !== null && decided !== "";
}
