import { startLesson } from '@demo/browser-core/lesson';
const steps = [
  {
    title: 'Two tabs, one edit',
    prompt:
      'Both tabs read revision 4. Tab A saves first. What should the server do with tab B’s edit based on revision 4?',
    choices: [
      'Replace the saved value',
      'Return the current revision',
      'Wait for tab A to close',
    ],
    answer: 1,
    hint: 'A stale edit needs a chance to merge with the latest value.',
  },
  {
    title: 'A missing reply',
    prompt:
      'The write succeeded, but your connection dropped before the reply arrived. What keeps a retry from counting the same step twice?',
    choices: [
      'Save the highest completed step',
      'Add one on every retry',
      'Trust the browser clock',
    ],
    answer: 0,
    hint: 'Sending the same absolute value twice should have the same effect as sending it once.',
  },
  {
    title: 'Back online',
    prompt:
      'One device finished step 2 offline. Another already finished step 3. Progress can only advance. What should both display?',
    choices: ['Step 2', 'Step 5', 'Step 3'],
    answer: 2,
    hint: 'Keep the furthest milestone reached on either device.',
  },
];
startLesson('course', steps, (area, step, choose) => {
  area.className = 'choices';
  step.choices.forEach((label, index) => {
    const button = document.createElement('button');
    button.className = 'site-button';
    button.textContent = label;
    button.onclick = () => choose(index);
    area.append(button);
  });
});
