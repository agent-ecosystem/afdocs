import { Command } from 'commander';
import { registerCheckCommand } from './commands/check.js';
import { AFDOCS_VERSION } from '../version.js';

export function run(argv: string[]): void {
  const program = new Command();

  program
    .name('afdocs')
    .description('Test your documentation site against the Agent-Friendly Documentation Spec')
    .version(AFDOCS_VERSION);

  registerCheckCommand(program);

  program.parse(argv);
}
