// Recalculate both confusion matrices from the de-identified decision ledger.
import { readFileSync } from "node:fs";

const lines = readFileSync(new URL("../docs/demo-inbox/cases.csv", import.meta.url), "utf8").trim().split("\n");
const fields = lines.shift().split(",");
const cases = lines.map(line => {
  const values = line.split(",");
  return Object.fromEntries(fields.map((field, index) => [field, values[index]]));
});

function score(rows, version) {
  const counts = { TP: 0, FP: 0, TN: 0, FN: 0, ambiguous: 0 };
  for (const row of rows) {
    if (row.expected === "?") counts.ambiguous++;
    else if (row[version] === "1") counts[row.expected === "+" ? "TP" : "FP"]++;
    else counts[row.expected === "-" ? "TN" : "FN"]++;
  }
  const { TP, FP, FN } = counts;
  const pct = n => n ? (TP / n * 100).toFixed(1) + "%" : "—";
  return { ...counts, precision: pct(TP + FP), recall: pct(TP + FN) };
}

const report = [];
for (const channel of ["email", "text"]) {
  const sample = cases.filter(c => c.channel === channel);
  for (const split of ["all", "review", "held", "alternate"]) {
    const rows = sample.filter(r => split === "all" || r.split === split ||
      (split === "alternate" && r.source.endsWith("-alt")));
    if (!rows.length) continue;
    for (const version of ["baseline", "proposed"]) {
      report.push({ channel, split, version, ...score(rows, version) });
    }
  }
}
console.table(report);

// This narrower question can be answered from the stored calendar decisions.
// The other rows would require the original messages to replay the new intent rules.
const action = new Set(["cancel", "decline", "proposed-time"]);
const reference = new Set(["updated-slot", "tentative", "reconfirmation", "routine"]);
const calendar = cases.filter(r => r.channel === "email" && (action.has(r.topic) || reference.has(r.topic)))
  .map(r => ({ ...r, expected: action.has(r.topic) ? "+" : "-", proposed: r.newReason === "calendar_cancel" ? "1" : "0" }));
console.log("Calendar notices at arrival, unified inbox action criterion");
console.table(["all", "review", "held"].flatMap(split => {
  const rows = calendar.filter(r => split === "all" || r.split === split);
  return ["baseline", "proposed"].map(version => ({ split, version, ...score(rows, version) }));
}));
