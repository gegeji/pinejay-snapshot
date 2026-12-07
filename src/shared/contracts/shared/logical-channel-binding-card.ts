export type BindingTemplate = 'book' | 'generic' | 'course';

export const LOGICAL_CHANNEL_TEMPLATE_BOOK_TARGET = 'template:book';
export const LOGICAL_CHANNEL_TEMPLATE_GENERIC_TARGET = 'template:generic';
export const LOGICAL_CHANNEL_TEMPLATE_COURSE_TARGET = 'template:course';
export const LOGICAL_CHANNEL_REBIND_BOOK_TARGET = 'rebind:book';
export const LOGICAL_CHANNEL_REBIND_GENERIC_TARGET = 'rebind:generic';
export const LOGICAL_CHANNEL_REBIND_COURSE_TARGET = 'rebind:course';
export const LOGICAL_CHANNEL_UNBIND_TARGET = 'action:unbind';
export const LOGICAL_CHANNEL_CANCEL_TARGET = 'action:cancel';

export interface BindingOptionCopy {
  label: string;
  selectedLabel: string;
}

const TEMPLATE_TARGETS: Record<string, { template: BindingTemplate; rebind: boolean }> = {
  [LOGICAL_CHANNEL_TEMPLATE_BOOK_TARGET]: { template: 'book', rebind: false },
  [LOGICAL_CHANNEL_TEMPLATE_GENERIC_TARGET]: { template: 'generic', rebind: false },
  [LOGICAL_CHANNEL_TEMPLATE_COURSE_TARGET]: { template: 'course', rebind: false },
  [LOGICAL_CHANNEL_REBIND_BOOK_TARGET]: { template: 'book', rebind: true },
  [LOGICAL_CHANNEL_REBIND_GENERIC_TARGET]: { template: 'generic', rebind: true },
  [LOGICAL_CHANNEL_REBIND_COURSE_TARGET]: { template: 'course', rebind: true },
};

const TEMPLATE_COPY: Record<BindingTemplate, { label: string; bound: string; switched: string }> = {
  book: { label: 'Book / reading', bound: 'Book / reading QA bound', switched: 'Switched to Book / reading QA' },
  generic: { label: 'General QA', bound: 'General QA bound', switched: 'Switched to General QA' },
  course: { label: 'Course / learning', bound: 'Course / learning bound', switched: 'Switched to Course / learning' },
};

export function decodeTemplateTarget(target: string): { template: BindingTemplate; rebind: boolean } | null {
  return Object.hasOwn(TEMPLATE_TARGETS, target) ? TEMPLATE_TARGETS[target] : null;
}

export function templateOptionCopy(template: BindingTemplate, rebind: boolean): BindingOptionCopy {
  const copy = TEMPLATE_COPY[template];
  return { label: copy.label, selectedLabel: rebind ? copy.switched : copy.bound };
}

export const UNBIND_OPTION_COPY: BindingOptionCopy = { label: 'Unbind topic', selectedLabel: 'Topic unbound' };

export function cancelOptionCopy(manage: boolean): BindingOptionCopy {
  return manage
    ? { label: 'Cancel', selectedLabel: 'No changes made' }
    : { label: 'Not now', selectedLabel: 'Not bound' };
}

export function channelOptionCopy(channelName: string): BindingOptionCopy {
  return { label: channelName, selectedLabel: `Bound to ${channelName}` };
}

export interface LogicalChannelTemplates {
  create(input: {
    readonly kind: BindingTemplate;
    readonly thread: string;
    readonly name?: string;
    readonly allowRebind?: boolean;
  }): { readonly logicalChannelId: string };
}
