// Plan-mode structured-output wiring: structurePlanSteps() parses a fake model's JSON into a
// clean string[] (null on bad input), and formatStructuredSteps() re-serializes it into the exact
// numbered-list text Plan.ts and titles.ts already parse. Only the model layer is faked.
// Run: npm run test:e2e:plan-structurer
import { structurePlanSteps, formatStructuredSteps } from '../src/agent/planStructurer';
import { __setPlanModelForTests } from '../src/agent/planStructurer';
import { createMockModel } from './mockModel';

let failures = 0;
const ok = (name: string, cond: boolean) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) failures++;
};

/** planStructurer builds its own picker-backed model now, so the fake is injected through the
 *  module seam rather than handed in as a Router. */
function scriptModel(content: string): void {
  __setPlanModelForTests(createMockModel([{ text: content }], 'planStructurer'));
}

async function main() {
  // --- structurePlanSteps: clean structured JSON -> matching string[] ---
  {
    scriptModel(JSON.stringify({ steps: ['Read routing.ts to find classifyTask', 'Add a plan branch before the classifier call'] }));
    const steps = await structurePlanSteps('Some confirmed plan prose with steps.');
    ok('parses a clean structured-output response into a string[]', Array.isArray(steps) && steps?.length === 2);
    ok('preserves step text verbatim (trimmed)', steps?.[0] === 'Read routing.ts to find classifyTask');
  }

  // --- structurePlanSteps: malformed JSON -> null (caller falls back to the regex parser) ---
  {
    scriptModel('This is not JSON at all.');
    const steps = await structurePlanSteps('Some confirmed plan prose.');
    ok('malformed model output falls back to null, not a throw', steps === null);
  }

  // --- structurePlanSteps: empty steps array -> null, not an empty array ---
  {
    scriptModel(JSON.stringify({ steps: [] }));
    const steps = await structurePlanSteps('Some confirmed plan prose.');
    ok('empty steps array normalizes to null', steps === null);
  }

  // --- structurePlanSteps: empty input text -> null without calling the model at all ---
  {
    const model = createMockModel([{ text: '{}' }], 'never-called');
    __setPlanModelForTests(model);
    const steps = await structurePlanSteps('   ');
    ok('blank plan text short-circuits to null', steps === null);
    ok('blank plan text never reaches the model', model.calls.length === 0);
  }

  // --- formatStructuredSteps: re-serialization matches Plan.ts/titles.ts's expected format ---
  {
    const text = formatStructuredSteps(['Read foo.ts', 'Edit bar.ts', 'Run the tests']);
    ok('formats as a 1-indexed numbered list', text === '1. Read foo.ts\n2. Edit bar.ts\n3. Run the tests');
    // Mirrors Plan.ts's own parsePlanSteps regex — confirms the round trip actually works.
    const parsed = text.split('\n').map((l) => l.match(/^\s*(?:[-*]|\d+[.)])\s+(.*)$/)?.[1]).filter(Boolean);
    ok('round-trips through the webview\'s own numbered-list parser unchanged', JSON.stringify(parsed) === JSON.stringify(['Read foo.ts', 'Edit bar.ts', 'Run the tests']));

    // A model that ignores "no numbering/bullets" used to produce "1. 1. read a.ts" in the card
    // and a doubled prefix in the todo list (audit 2026-12-22).
    const stray = formatStructuredSteps(['1. read a.ts', '- edit b.ts', '3) run tests', '• ship it']);
    ok('a stray "1." is not doubled', stray.startsWith('1. read a.ts'), stray.split('\n')[0]);
    ok('a stray bullet is dropped', stray.split('\n')[1] === '2. edit b.ts', stray.split('\n')[1]);
    ok('"3)" and "•" are dropped too', stray.split('\n')[2] === '3. run tests' && stray.split('\n')[3] === '4. ship it', stray.split('\n').slice(2).join(' | '));
  }

  console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => { console.error('FATAL', err); process.exit(1); });
