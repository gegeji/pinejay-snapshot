export type Compat<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;
