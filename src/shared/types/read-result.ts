export interface ReadResult<T> {
  value: T | null;
  err: Error | null;
}
