import { terminalBase } from './session.js';

export const terminalFontFamily =
  '"FiraCode Nerd Font", "Hiragino Sans JP", "Hiragino Sans TC", "Hiragino Sans SC", monospace';

export function terminalConfig(port: number, credential: string): string {
  return `address = "127.0.0.1"
port = "${port}"
path = "${terminalBase}/"
credential = "${credential}"
enable_basic_auth = true
permit_write = true
permit_arguments = false
pass_headers = false
max_connection = 4
confirm_close = false
quiet = false
preferences {
  font_family = ${JSON.stringify(terminalFontFamily)}
  font_size = 14
}
`;
}
