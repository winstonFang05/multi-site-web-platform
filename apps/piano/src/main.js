import { startLesson } from '@demo/browser-core/lesson';
const steps = [
  {
    title: 'Find middle C',
    prompt:
      'This octave starts at middle C. Choose the white key just before the pair of black keys.',
    answer: 'C',
    hint: 'Look for the leftmost white key.',
  },
  {
    title: 'Find F',
    prompt: 'Choose the white key immediately before the group of three black keys.',
    answer: 'F',
    hint: 'Try the fourth white key from the left.',
  },
  {
    title: 'Find A',
    prompt: 'Choose the white key between the last two black keys.',
    answer: 'A',
    hint: 'Try the second white key from the right.',
  },
];
startLesson('piano', steps, (area, step, choose) => {
  area.className = 'keys';
  for (const note of 'CDEFGAB') {
    const button = document.createElement('button');
    button.textContent = note;
    button.onclick = () => choose(note);
    area.append(button);
  }
});
