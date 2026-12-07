import { describe, expect, it } from 'vitest';

import { chosenOptionText, disabledSelectionRows } from './selection-keyboard.js';

describe('disabledSelectionRows', () => {
  it('collapses next-step controls into the one chosen button', () => {
    expect(disabledSelectionRows({ label: '举个例子', options: [] })).toEqual([['已选：举个例子']]);
  });

  it('keeps every option of a card in order and marks only the chosen one', () => {
    expect(
      disabledSelectionRows({
        label: 'B. 3%',
        options: [
          { label: 'A. 2.7%', chosen: false },
          { label: 'B. 3%', chosen: true },
          { label: 'C. 3.3%', chosen: false },
        ],
      }),
    ).toEqual([['A. 2.7%'], ['已选：B. 3%'], ['C. 3.3%']]);
  });

  it('writes the marker from the course copy', () => {
    expect(chosenOptionText('甲')).toBe('已选：甲');
  });
});
