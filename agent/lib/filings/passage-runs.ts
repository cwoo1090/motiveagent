// A source excerpt displayed on either side of this gap can be cited
// independently. The join is display metadata, never a filing quotation.
export const filingPassageGap = "\n[…]\n";

export function filingPassageRuns(passage: string) {
  return passage.split(filingPassageGap).filter((run) => run.trim().length > 0);
}
