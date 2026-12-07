export type EntityField = 'names' | 'firstMentioned' | 'latest' | 'gender' | 'kinship';

const COMMON: readonly EntityField[] = ['names', 'firstMentioned', 'latest'];

const BY_TYPE: Readonly<Record<string, readonly EntityField[]>> = {
  person: ['names', 'gender', 'kinship', 'firstMentioned', 'latest'],
};

export function entityFields(type: string): readonly EntityField[] {
  return Object.hasOwn(BY_TYPE, type) ? BY_TYPE[type]! : COMMON;
}
