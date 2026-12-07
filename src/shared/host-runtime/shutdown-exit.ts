export function hostShutdownExitCode(clean: boolean, operatorStop: boolean): 0 | 1 {
  return clean || operatorStop ? 0 : 1;
}
