import i18next from 'i18next';

import { coursesResources } from '../../shared/i18n/courses-copy.js';
import { message } from '../../shared/i18n/messages.js';
import { renderMessage } from '../../shared/i18n/render.js';

export interface LearningSelection {
  label: string;
  options: ReadonlyArray<{ label: string; chosen: boolean }>;
}

const engine = i18next.createInstance();
void engine.init({
  resources: coursesResources,
  lng: 'zh-CN',
  fallbackLng: false,
  initAsync: false,
  interpolation: { escapeValue: false },
});

export function chosenOptionText(label: string): string {
  return renderMessage(engine, message('courses.ui.chosenOption', { label }), undefined, 'zh-CN');
}

export function disabledSelectionRows(selection: LearningSelection): string[][] {
  if (selection.options.length === 0) return [[chosenOptionText(selection.label)]];
  return selection.options.map((option) => [option.chosen ? chosenOptionText(option.label) : option.label]);
}
