import { scanBuildRevisions, type BuildScan } from './running-build.js';

process.once('message', (input: BuildScan) => {
  process.send!(scanBuildRevisions(input));
});
