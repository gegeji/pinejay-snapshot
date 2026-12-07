export interface EudicWord {
  word: string;
  phon: string;
  exp: string;
  context: string;
  star: number;
  addTime: string;
}

export function wordFormKey(word: string): string {
  return word.normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US');
}
