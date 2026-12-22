/* Plan card guards, from the 2026-12-22 webview audit:
 *  - "No steps left" could never fire: collectSteps() prefixes `Reading: …`, so the serialized
 *    string was never empty and an emptied card went straight to Execute (an unintended agent
 *    turn) or Save (a junk plan file);
 *  - "keep at least one step" counted `.tm-plan-step`, which the "+ Add step" row also carries, so
 *    the LAST real step could be deleted;
 *  - the duplicate-notice guard looked for a node inserted as a SIBLING, so notices stacked.
 * TARGET media/src/ui/components/Plan.ts. Run: npm run test:e2e:plan-card-guards */
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost' });
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  Node: dom.window.Node,
  Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement,
  KeyboardEvent: dom.window.KeyboardEvent,
  MouseEvent: dom.window.MouseEvent,
});

let bad = 0;
const ok = (n: string, c: boolean, d = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${d ? `   (${d})` : ''}`); if (!c) bad++; };

async function main(): Promise<void> {
  const { createPlan } = await import('../media/src/ui/components/Plan');

  const data = {
    id: 'p1',
    title: 'Rename the thing',
    reading: 'The helper is named inconsistently.',
    sections: [{ id: 's1', title: 'Steps', tasks: [{ id: 't1', title: 'Rename getCwd to currentDir', completed: false }] }],
    createdAt: Date.now(),
    completedTasks: 0,
    totalTasks: 1,
  };
  const mount = (handlers: Record<string, unknown>) => {
    const card = createPlan({ data, mode: 'edit', summary: '1 step', ...handlers });
    document.body.innerHTML = '';
    document.body.appendChild(card);
    return card;
  };

  console.log('— an emptied card never sends a "plan" —');
  {
    const runs: string[] = [];
    const card = mount({ onExecute: (s: string) => runs.push(`exec:${s}`), onApprove: (s: string) => runs.push(`save:${s}`) });
    const rows = card.querySelectorAll<HTMLElement>('.tm-plan-step-text');
    ok('the card starts with exactly one editable step', rows.length === 1, String(rows.length));
    rows[0].textContent = '';
    card.querySelector<HTMLElement>('.tm-plan-action.primary')!.click();
    ok('Execute on a card with no steps does NOT start a run', runs.length === 0, JSON.stringify(runs));
    ok('it says why', !!document.querySelector('.tm-plan-empty-warning'));

    // A second click must not stack a second notice.
    card.querySelector<HTMLElement>('.tm-plan-action.primary')!.click();
    ok('rapid clicks do not stack notices', document.querySelectorAll('.tm-plan-empty-warning').length === 1,
      String(document.querySelectorAll('.tm-plan-empty-warning').length));
  }

  console.log('— the LAST step cannot be deleted (the add row is not a step) —');
  {
    const runs: string[] = [];
    const card = mount({ onApprove: (s: string) => runs.push(s) });
    card.querySelector<HTMLElement>('.tm-plan-step-del')!.click();
    ok('the only real step survives the delete click', card.querySelectorAll('.tm-plan-step-text').length === 1,
      String(card.querySelectorAll('.tm-plan-step-text').length));

    // A card whose steps were all rejected is just as empty.
    card.querySelector<HTMLElement>('.tm-plan-step-reject')!.click();
    card.querySelector<HTMLElement>('.tm-plan-action:not(.primary):not(.danger)')!.click(); // Save
    ok('Save with every step rejected is refused too', runs.length === 0, JSON.stringify(runs));
  }

  // Everything else in the card still works: a normal Execute carries the collected steps.
  {
    const runs: string[] = [];
    const card = mount({ onExecute: (s: string) => runs.push(s) });
    card.querySelector<HTMLElement>('.tm-plan-action.primary')!.click();
    ok('a real plan still executes and carries its step', runs.length === 1 && /Rename getCwd/.test(runs[0]), JSON.stringify(runs));
  }

  console.log('\n' + (bad === 0 ? 'PLAN GUARDS HOLD' : `${bad} FAILED`));
  process.exit(bad === 0 ? 0 : 1);
}

void main();
