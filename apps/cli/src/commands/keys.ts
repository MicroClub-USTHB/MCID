import { Command } from 'commander';
import { exitWithError } from '../errors.js';
import type { components } from '../generated/api.js';
import { getClient } from '../lib/client.js';
import { confirmDestructive } from '../lib/confirm.js';
import { addListPaging, pageRows, type ListPaging } from '../lib/help.js';
import {
  formatDate,
  listOutputFormat,
  printJson,
  printQuiet,
  printSuccess,
  printTable,
  toCsv,
} from '../lib/output.js';
import { colors } from '../lib/tui.js';

type SigningKeySummary = components['schemas']['SigningKeySummaryDto'];
type WithdrawSigningKeyResponse = components['schemas']['WithdrawSigningKeyResponseDto'];

function formatStage(status: unknown): string {
  const stage = String(status ?? '-');
  if (stage === 'signing') return colors.green(stage);
  if (stage === 'pending') return colors.cyan(stage);
  if (stage === 'retiring') return colors.yellow(stage);
  return colors.dim(stage);
}

export function registerKeysCommand(program: Command): void {
  const keysCmd = program
    .command('keys')
    .description('List and withdraw JWT signing keys (root only)');

  addListPaging(keysCmd.command('list').alias('ls').description('List signing keys, oldest first'))
    .option('--profile <name>', 'Profile to use')
    .option('--json', 'Output as JSON')
    .option('-o, --output <format>', 'Output format (table|json|csv)', 'table')
    .option('-q, --quiet', 'Only print key IDs')
    .action(
      async (
        options: {
          profile?: string;
          json?: boolean;
          output?: 'table' | 'json' | 'csv';
          quiet?: boolean;
        } & ListPaging,
      ) => {
        try {
          const outFormat = listOutputFormat(options);
          const client = await getClient(options.profile);
          const allKeys = await client.get<SigningKeySummary[]>('/admin/signing-keys', {
            resource: 'signing key',
          });
          const keys = pageRows(allKeys, options);

          if (outFormat === 'quiet') {
            printQuiet(keys.map((k) => k.kid));
            return;
          }
          if (outFormat === 'json') {
            printJson(keys);
            return;
          }
          if (outFormat === 'csv') {
            process.stdout.write(toCsv(keys as unknown as Record<string, unknown>[]));
            return;
          }

          printTable({
            columns: [
              { header: 'KID', key: 'kid', format: (v) => colors.bold(String(v)) },
              { header: 'STAGE', key: 'status', format: formatStage },
              {
                header: 'SIGN FROM',
                key: 'signFrom',
                format: (v) => formatDate(typeof v === 'string' ? v : null),
              },
              {
                header: 'UNPUBLISH AT',
                key: 'unpublishAt',
                format: (v) => formatDate(typeof v === 'string' ? v : null),
              },
            ],
            data: keys as unknown as Record<string, unknown>[],
          });
        } catch (err) {
          exitWithError('keys list', err);
        }
      },
    );

  keysCmd
    .command('withdraw <kid>')
    .description('Withdraw a signing key from the JWKS immediately')
    .option('--yes', 'Skip confirmation')
    .option('--json', 'Output as JSON')
    .option('--profile <name>', 'Profile to use')
    .action(async (kid: string, options: { yes?: boolean; json?: boolean; profile?: string }) => {
      try {
        await confirmDestructive({
          resourceType: 'signing key',
          resourceName: kid,
          action: 'withdraw',
          yesFlag: options.yes,
        });

        const client = await getClient(options.profile);
        const res = await client.post<WithdrawSigningKeyResponse>(
          `/admin/signing-keys/${encodeURIComponent(kid)}/withdraw`,
          undefined,
          { resource: 'signing key', id: kid },
        );

        if (options.json) {
          printJson(res);
          return;
        }

        printSuccess(`Signing key "${res.withdrawn}" withdrawn`);
        if (res.signer) {
          process.stdout.write(`Signing from now on: ${colors.green(res.signer)}\n`);
        } else {
          process.stdout.write(
            `Signing from now on: ${colors.yellow('none (SIGNING_MASTER_KEY is not set)')}\n`,
          );
        }
      } catch (err) {
        exitWithError('keys withdraw', err);
      }
    });
}
