export type StyleSetPaletteRole =
  | 'paper'
  | 'ink'
  | 'ink-muted'
  | 'rule'
  | 'accent'
  | 'surface'
  | 'series-1'
  | 'series-2'
  | 'series-3'
  | 'series-4'
  | 'series-5'
  | 'series-6';

export interface StyleSetColor {
  hex: string;
  name: string;
  use: string;
  role: StyleSetPaletteRole | null;
}

export interface StyleSetFont {
  id: string;
  weights: number[];
  use: string;
}

export interface StyleSetVariantOption {
  id: string;
  label: string;
  colors?: StyleSetColor[];
  warmPaper?: boolean;
}

export interface StyleSetVariable {
  label: string;
  options: StyleSetVariantOption[] | null;
}

export type StyleSetId =
  'economist' | 'nikkei' | 'swiss' | 'journal' | 'blueprint' | 'ft' | 'isotype' | 'twreporter' | 'thepaper' | 'artwork';

export interface StyleSet {
  id: StyleSetId;
  number: string;
  name: string;
  source: string;
  conditions: string[];
  colors: StyleSetColor[];
  maxChromatic: number;
  fonts: StyleSetFont[];
  typeScale: string;
  minFontPx: number;
  minLineHeight: number;
  suitedFor: string;
  notSuitedFor: string;
  variable: StyleSetVariable | null;
  format: { orientation: 'landscape' | 'portrait' | 'any'; aspect?: [number, number] };
  icons: 'none' | 'isotype';
  drawn: boolean;
  sample: string;
}
