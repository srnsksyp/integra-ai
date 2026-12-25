export function summaryHeadingKind(value: unknown): "actions" | "decisions" | null {
  if (typeof value !== "string") return null;
  const heading = value.trim().toLowerCase();
  if (heading === "action items") return "actions";
  if (heading === "key decisions") return "decisions";
  return null;
}
