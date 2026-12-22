import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost' });
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  Node: dom.window.Node,
  Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement,
});

let passed = 0;
function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAIL: ${message}`);
  passed++;
  console.log(`  ✓ ${message}`);
}

async function main(): Promise<void> {
  const { createTodoSheet } = await import('../media/src/ui/components/TodoSheet');
  const todoSheet = createTodoSheet();
  document.body.appendChild(todoSheet.root);
  const progress = todoSheet.root.querySelector<HTMLElement>('[role="progressbar"]')!;
  const progressFill = todoSheet.root.querySelector<HTMLElement>('.tm-todosheet-progress-fill')!;
  const status = todoSheet.root.querySelector<HTMLElement>('[role="status"]')!;
  const bar = todoSheet.root.querySelector<HTMLButtonElement>('.tm-todobar')!;

  const firstState = {
    title: 'Tasks',
    running: true,
    steps: [
      { text: 'Inspect the existing checklist', status: 'done' as const },
      { text: 'Add a progress indicator', status: 'done' as const },
      { text: 'Announce changed steps', status: 'active' as const },
      { text: 'Test failure and completion states', status: 'pending' as const },
      { text: 'Review narrow-sidebar layout', status: 'pending' as const },
    ],
  };
  todoSheet.update(firstState);
  assert(progress.getAttribute('aria-valuemax') === '5', 'progress max reflects checklist size');
  assert(progress.getAttribute('aria-valuenow') === '2', 'progress value reflects completed steps');
  assert(progress.getAttribute('aria-valuetext') === '2 of 5 steps complete',
    'progress bar exposes a readable completion summary');
  assert(progressFill.style.width === '40%', 'visual progress fill matches completed steps');
  assert(status.textContent?.includes('Current step: Announce changed steps.'),
    'initial TODO state announces its active step');

  const secondState = {
    ...firstState,
    steps: firstState.steps.map((step, index) => ({
      ...step,
      status: (index === 0 || index === 1 || index === 2 ? 'done' : index === 3 ? 'active' : 'pending') as typeof step.status,
    })),
  };
  todoSheet.update(secondState);
  assert(progress.getAttribute('aria-valuenow') === '3' && progressFill.style.width === '60%',
    'progress updates when a step completes');
  assert(status.textContent?.includes('Current step: Test failure and completion states.'),
    'status announces the newly active step');

  const announcement = status.textContent;
  todoSheet.update(secondState);
  assert(status.textContent === announcement, 'unchanged updates do not repeat announcements');

  todoSheet.update({
    ...secondState,
    running: false,
    finished: true,
    steps: secondState.steps.map((step, index) => ({
      ...step,
      status: index === 3 ? 'failed' as const : step.status,
    })),
  });
  assert(status.textContent?.includes('finished with 1 failed step'),
    'terminal failure is announced with the failed-step count');

  const completedSheet = createTodoSheet();
  completedSheet.update({
    title: 'Plan',
    running: true,
    steps: [{ text: 'Complete the requested change', status: 'active' }],
  });
  completedSheet.update({
    title: 'Plan',
    running: false,
    finished: true,
    steps: [{ text: 'Complete the requested change', status: 'done' }],
  });
  assert(completedSheet.root.querySelector('[role="status"]')?.textContent ===
    'Plan completed. 1 of 1 step complete.',
  'successful completion is announced with the final progress');

  const zeroSteps = createTodoSheet();
  zeroSteps.update({ title: 'Tasks', steps: [] });
  assert(zeroSteps.root.querySelector('.tm-todosheet-progress')?.classList.contains('hidden') === true,
    'progress bar stays hidden for an empty checklist');
  assert(zeroSteps.root.querySelector('[role="progressbar"]')?.getAttribute('aria-valuemax') === '1',
    'empty progress state keeps ARIA range valid');

  todoSheet.update(null);
  assert(bar.classList.contains('hidden') && status.textContent === '',
    'clearing TODO state hides the bar and clears the live announcement');
  // Audit 2026-12-22: the AUTO_CLEAR timer hid the bar without telling the host, so the next
  // busy:false (or a session switch) re-rendered the already-cleared checklist above the composer.
  {
    let dismissals = 0;
    const auto = createTodoSheet({ onDismiss: () => dismissals++ });
    document.body.appendChild(auto.root);
    auto.update({
      title: 'Tasks', running: false, finished: true,
      steps: [{ text: 'Ship it', status: 'done' as const }],
    });
    await new Promise((r) => setTimeout(r, 6_500));
    assert(auto.root.querySelector('.tm-todobar')!.classList.contains('hidden'), 'the auto-cleared bar is hidden');
    assert(dismissals === 1, 'auto-clear tells the host to drop its state too (not just the bar)');
    auto.update({
      title: 'Tasks', running: false, finished: true,
      steps: [{ text: 'Ship it', status: 'done' as const }],
    });
    assert(dismissals === 1, 'and the host is not asked twice for the same clear');
  }

  // A clear that arrives while the sheet is OPEN must reset the open state, or openSheet() early
  // returns forever and the bar looks dead.
  {
    const flip = createTodoSheet();
    document.body.appendChild(flip.root);
    const state = { title: 'Tasks', running: true, steps: [{ text: 'One', status: 'active' as const }] };
    const flipBar = flip.root.querySelector<HTMLButtonElement>('.tm-todobar')!;
    flip.update(state);
    flipBar.click(); // open
    flip.update(null); // session switch / revert / aborted run
    flip.update(state);
    flipBar.click(); // must open the sheet, not be swallowed
    assert(flip.root.querySelector('.tm-todosheet')!.classList.contains('hidden') === false,
      'after a clear-while-open, the next click opens the sheet again');
  }

  console.log(`Passed ${passed} TODO sheet checks.`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
