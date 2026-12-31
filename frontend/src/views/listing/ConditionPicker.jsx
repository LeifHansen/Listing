/* The condition, asked the way eBay asks it.

   For most of eBay it is one question -- New, Used, For parts -- and this
   is the dropdown it always was, offering what the category takes. For a
   trading card it is two: "Graded or Ungraded?" first, and then either the
   grading service + grade (+ certification number) or the card's condition
   on eBay's ladder (Near Mint or Better / Excellent / Very Good / Poor, or
   the CCG played-ness wording). eBay refuses a card that stops at the first
   answer, so the second step appears the moment a condition that carries
   one is picked -- with eBay's own labels, eBay's own ladder and eBay's own
   ids (lib/conditions explains where they come from).

   Renders a FRAGMENT: the parent supplies the grid, so the same control sits
   in the editor's condition row and in a card's quick-edit panel. Step 1 is
   one cell; each second-step answer is another. */
import { useId, useState } from "react";
import { Field, Input, Select } from "@/components/ui/fields";
import { cn } from "@/lib/utils";
import { FieldProblem, Required } from "./Section";
import {
  CONDITIONS, conditionLabel, descriptorProblems, descriptorsFor, fitDescriptors,
  hasDescriptors, withDescriptor,
} from "@/lib/conditions";

/* The step-1 options: what the category offers once we know, the generic
   list until then -- plus whatever the listing is currently set to, always.
   A controlled <select> whose value isn't among its options renders BLANK,
   and a condition that looks unset is how a seller "fixes" a field that was
   already right. */
function conditionOptions(conditions, current) {
  const options = (conditions && conditions.length)
    ? conditions.map((c) => ({ value: c.enum, label: c.label || conditionLabel(c.enum) }))
    : CONDITIONS.map((c) => ({ value: c, label: conditionLabel(c) }));
  return options.some((o) => o.value === current) || !current
    ? options
    : [{ value: current, label: conditionLabel(current) }, ...options];
}

/**
 * @param conditions  eBay's condition list for the category
 *                    ([{enum, label, descriptors}]), or null/[] when unknown.
 * @param checked     false when the lookup could not run (help text says so).
 * @param condition   the listing's condition enum.
 * @param descriptors the listing's condition_descriptors.
 * @param onChange    ({condition, condition_descriptors}) => void -- always
 *                    both, because changing the first answer changes which
 *                    second answers still apply.
 * @param fixLevel    undefined | "warn" | "true" -- the ring the blocked
 *                    control(s) get. Only the control that is actually wrong
 *                    rings: the step-1 select when the condition is missing
 *                    or refused, a second-step control when its answer is.
 *                    The ring is never the only sign: the same control gets
 *                    words under it saying what to do.
 * @param problem     what to say under step 1 when it is the one that is
 *                    wrong (the blocker's sentence); the second-step words
 *                    are worked out here, per answer.
 * @param describedBy ids of anything else that describes step 1 (the AI
 *                    suggestion line in the editor).
 * @param cellClassName the grid placement of every cell, from the parent.
 */
export function ConditionPicker({
  conditions, checked = true, condition, descriptors, onChange, fixLevel,
  problem, describedBy, cellClassName,
}) {
  // What a free-text answer shows while it is being typed. The stored
  // answer is fitted (lib/conditions trims it, as eBay will), and a field
  // that showed the stored answer swallowed every space as it was typed:
  // "AB 12" could not be entered a character at a time. The draft is the
  // text as typed; it is dropped on blur, when the fitted answer shows.
  const [typing, setTyping] = useState({});
  const ids = useId();
  const step1ProblemId = `${ids}-problem`;
  const list = Array.isArray(conditions) ? conditions : [];
  const current = String(condition || "");
  const options = conditionOptions(list, current);
  const meta = descriptorsFor(list, current);
  const fitted = fitDescriptors(descriptors, meta);
  const problems = descriptorProblems(fitted, meta);
  const twoStep = hasDescriptors(list);

  const conditionOk = !!current && (!list.length || list.some((c) => c.enum === current));
  // A ring with nothing specific to hang it on (eBay named "condition" in a
  // refusal) lands on step 1.
  const step1Fix = fixLevel && (!conditionOk || !problems.length) ? fixLevel : undefined;
  const fixFor = (d) => (fixLevel && problems.some((p) => p.descriptor.id === d.id)
    ? fixLevel : undefined);

  const pickCondition = (next) => onChange({
    condition: next,
    condition_descriptors: fitDescriptors(fitted, descriptorsFor(list, next)),
  });
  const answer = (d, value) => onChange({
    condition: current,
    condition_descriptors: withDescriptor(fitted, meta, d, value),
  });
  const valueOf = (d) => {
    const hit = fitted.find((x) => x.id === d.id);
    return d.free_text ? (hit?.text || "") : (hit?.values?.[0] || "");
  };

  // "Graded or Ungraded?" -- the first question, in eBay's words for the
  // category, when there is a second.
  const question = twoStep && list.length <= 3
    ? list.map((c) => c.label || conditionLabel(c.enum)).join(" or ") + "?"
    : undefined;
  // A consequence, so it is in view rather than behind the ⓘ (decision D1):
  // a condition picked from the general list can still be refused at
  // publish (eBay error 25021).
  const note = checked === false
    ? "We couldn’t check which conditions eBay allows in this category, so "
      + "these are the general ones. eBay may refuse one it doesn’t take here."
    : undefined;
  const step1Problem = step1Fix && (problem?.text
    || (!current ? "Pick the item's condition." : ""));
  // The words under a second-step answer, only while the section is marked:
  // the ring and the words appear together.
  const problemFor = (d) => {
    if (!fixFor(d)) return "";
    const p = problems.find((x) => x.descriptor.id === d.id);
    if (!p) return "";
    if (p.problem === "not_offered") {
      return `eBay doesn't offer that ${d.name.toLowerCase()} here. Choose another.`;
    }
    return d.free_text ? `Enter the ${d.name.toLowerCase()}.` : `Choose the ${d.name.toLowerCase()}.`;
  };

  return (
    <>
      <Field label="Condition"
        hint={<>{question && `(${question}) `}<Required /></>}
        note={note} className={cellClassName}>
        <Select
          value={current}
          needsFix={step1Fix}
          aria-required="true"
          aria-invalid={step1Fix === "true" || undefined}
          aria-describedby={[step1Problem && step1ProblemId, describedBy]
            .filter(Boolean).join(" ") || undefined}
          onChange={(e) => pickCondition(e.target.value)}
        >
          {options.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
        </Select>
        <FieldProblem id={step1ProblemId} level={step1Problem ? step1Fix : undefined}>
          {step1Problem}
        </FieldProblem>
      </Field>
      {meta.map((d) => {
        const words = problemFor(d);
        const wordsId = `${ids}-${d.id}-problem`;
        const draft = typing[d.id];
        return (
          <Field key={d.id} label={d.name}
            hint={d.required ? <Required /> : "(optional)"}
            className={cn(cellClassName, d.free_text && "col-span-2")}>
            {d.free_text ? (
              <Input
                placeholder={d.required ? d.name : `${d.name} (optional)`}
                maxLength={d.max_length || undefined}
                value={draft ?? valueOf(d)}
                needsFix={fixFor(d)}
                aria-required={d.required ? "true" : undefined}
                aria-invalid={fixFor(d) === "true" || undefined}
                aria-describedby={words ? wordsId : undefined}
                onChange={(e) => {
                  const text = e.target.value;
                  setTyping((t) => ({ ...t, [d.id]: text }));
                  answer(d, text);
                }}
                onBlur={() => setTyping(({ [d.id]: _gone, ...rest }) => rest)}
              />
            ) : (
              <Select
                value={valueOf(d)}
                needsFix={fixFor(d)}
                aria-required={d.required ? "true" : undefined}
                aria-invalid={fixFor(d) === "true" || undefined}
                aria-describedby={words ? wordsId : undefined}
                onChange={(e) => answer(d, e.target.value)}
              >
                <option value="">Choose…</option>
                {(d.values || []).map((v) => (
                  <option key={v.id} value={v.id}>{v.name}</option>
                ))}
              </Select>
            )}
            <FieldProblem id={wordsId} level={words ? fixFor(d) : undefined}>{words}</FieldProblem>
          </Field>
        );
      })}
    </>
  );
}
