import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['.claude/skills/**/tests/*.test.ts'],
    // Same storage sandbox as the main suite: no skill test may resolve this
    // machine's installation.
    setupFiles: ['./tests/setup/isolated-storage.ts'],
  },
});
