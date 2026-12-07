export function createProviderLogger(prefix: string): (msg: string) => void {
  return (msg: string) => {
    console.error(`[${prefix}] ${msg}`);
  };
}
