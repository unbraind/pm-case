import { readSettings, normalizeItemId } from '@unbrained/pm-cli/sdk';
import { defineCommand } from '@unbrained/pm-cli/sdk/authoring';
import type { CommandHandlerContext, ExtensionApi, FlagDefinition } from '@unbrained/pm-cli/sdk/authoring';
import { createCaseModel, proposeCases, selectCases, recordCaseOutcome, caseCoverage, explainCaseTuple, casePacket } from './api.ts';
import { parse, CreateCaseModelInputSchema, RecordCaseOutcomeInputSchema } from './schema.ts';
import { persistedSchemaPort } from './host.ts';
import type { Host } from './host.ts';
import { insist, refusal, CaseRefusal } from './errors.ts';
import { envelope, fitEnvelope, fitsBudget, refusalEnvelope, renderOutput } from './output.ts';
import type { CaseData } from './output.ts';
/** Refuse empty, repeated or non-scalar CLI guards before dispatch; a refusal names the option. */
function scalar(value: unknown, name: string): string { insist(typeof value === 'string' && value.trim().length > 0, 'invalid_input', `${name} needs one value that is not empty`, 'Run the command with --help to see its options'); return value; }
/** Validate native output controls without rounding or accepting trailing garbage. */
function integer(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  insist((typeof value === 'string' || typeof value === 'number') && /^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value)) && Number(value) > 0, 'invalid_input', 'Output control must be a positive integer'); return Number(value);
}
/** Bounded fatal UTF-8 JSON ingestion from inline input or stdin, never a side file. */
export async function inputJson(value: unknown, source: AsyncIterable<Uint8Array> = process.stdin): Promise<Record<string, unknown>> {
  let text = scalar(value, '--input');
  if (text === '-') {
    const chunks: Buffer[] = []; let bytes = 0;
    for await (const chunk of source) { const data = Buffer.from(chunk); bytes += data.length; insist(bytes <= 262144, 'invalid_input', 'Input exceeds 256 KiB'); chunks.push(data); }
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)); } catch { throw new CaseRefusal('invalid_input', 'Malformed UTF-8 JSON'); }
  }
  insist(Buffer.byteLength(text) <= 262144, 'invalid_input', 'Input exceeds 256 KiB'); let data: unknown;
  try { data = JSON.parse(text) as unknown; } catch { throw new CaseRefusal('invalid_input', 'Malformed JSON'); }
  insist(data !== null && typeof data === 'object' && !Array.isArray(data), 'invalid_input', 'Input must be a strict JSON object'); return data as Record<string, unknown>;
}
/** Dispatch all CLI operations through the same public SDK kernels. */
export async function runCommand(command: string, ctx: CommandHandlerContext): Promise<unknown> {
  try {
    insist(ctx.sdk !== undefined, 'backend_unsupported', 'Host did not supply a native SDK client', 'Use a supported pm-cli release or a conforming authorized host');
    const persisted = (await ctx.sdk.client.schemaListFields()).fields.find(field => field.key === 'case_state');
    insist(persisted === undefined || persisted.type === 'object', 'invalid_record', 'case_state has an incompatible schema');
    const host: Host = { client: persisted ? persistedSchemaPort(ctx.sdk.client) : ctx.sdk.client, fitOutputEnvelope: ctx.sdk.fitOutputEnvelope, capabilities: { native_item_cas: true, create_if_absent: true, provider: 'directory-host' }, normalizeId: async id => normalizeItemId(id, (await readSettings(ctx.pm_root)).id_prefix) };
    const settings = (await ctx.sdk.readSettingsSection('case')).value;
    insist(settings === undefined || (settings !== null && typeof settings === 'object' && !Array.isArray(settings) && Object.keys(settings).every(key => key === 'output_budget')), 'invalid_record', 'Unsupported package settings');
    const policy = settings as { output_budget?: unknown } | undefined; const flags = ctx.options;
    insist(ctx.global.outputInclude === undefined && ctx.global.outputSession === undefined && ctx.global.outputRowContract === undefined, 'invalid_input', 'Generic projection would omit mandatory coverage witnesses', 'Use case packet --limit');
    insist(flags.budget === undefined || ctx.global.outputBudget === undefined, 'invalid_input', 'Choose one budget transport');
    const requested = flags.budget === undefined ? ctx.global.outputBudget : flags.budget;
    // The stored setting is read lazily: an explicit budget must never be refused by an invalid stored policy value.
    const budget = requested === 'unbounded' ? 8192 : requested !== undefined ? integer(requested, 1600) : integer(policy?.output_budget, 1600);
    insist(requested !== undefined || budget <= 8192, 'invalid_input', 'Stored output budget exceeds the 8192 token ceiling');
    insist(command === 'packet' || (ctx.global.outputCursor === undefined && ctx.global.outputLimit === undefined), 'invalid_input', 'Pagination applies only to case packet');
    insist(flags.cursor === undefined || ctx.global.outputCursor === undefined, 'invalid_input', 'Choose one cursor transport', 'Use --cursor for package continuation');
    insist(flags.limit === undefined || ctx.global.outputLimit === undefined, 'invalid_input', 'Choose one limit transport');
    const id = await host.normalizeId!(command === 'create' ? scalar(flags.id, '--id') : scalar(ctx.args[0], 'The case model id')); let data: CaseData;
    if (command === 'create' || command === 'record') {
      const raw = await inputJson(flags.input); insist(!Object.keys(raw).some(key => ['id','op','revision','budget'].includes(key)), 'invalid_input', 'Use explicit identity, operation and revision flags');
      const op = scalar(flags.op, '--op');
      if (command === 'create') data = await createCaseModel(host, parse(CreateCaseModelInputSchema, { ...raw, id, op, budget }));
      else data = await recordCaseOutcome(host, parse(RecordCaseOutcomeInputSchema, { ...raw, id, op, revision: scalar(flags.revision, '--revision'), budget }));
    } else if (command === 'propose') data = await proposeCases(host, { id, max_cases: integer(flags.maxCases, 256) });
    else if (command === 'select') data = await selectCases(host, { id, max_cases: integer(flags.maxCases, 256), proposal: scalar(flags.proposal, '--proposal'), revision: scalar(flags.revision, '--revision'), op: scalar(flags.op, '--op'), budget });
    else if (command === 'coverage') data = await caseCoverage(host, { id });
    else if (command === 'explain') data = await explainCaseTuple(host, { id, tuple: scalar(flags.tuple, '--tuple') });
    else { insist(command === 'packet', 'invalid_input', 'Unknown case command'); data = await casePacket(host, { id, limit: integer(ctx.global.outputLimit ?? flags.limit, 20), cursor: flags.cursor === undefined ? ctx.global.outputCursor : scalar(flags.cursor, '--cursor') }, page => fitsBudget(host, envelope(page), budget)); }
    return fitEnvelope(host, envelope(data), budget);
  } catch (error) { return fitEnvelope({ fitOutputEnvelope: ctx.sdk?.fitOutputEnvelope }, refusalEnvelope(refusal(error)), 1600); }
}
/** What each option means. A name that ends in "?" in the list of a command marks an option that it can go without. */
const OPTIONS = {
  id: 'Id of the new case model, up to 96 letters, digits, _ . : -; pm adds the id prefix of the project',
  op: 'Your name for this write; the same name with the same input is written once, so a retry is safe',
  revision: 'Revision from your last read of the model, 64 hex characters; a newer one refuses the write',
  'max-cases': 'Most cases of a cover, 1 to 256, default 256; select needs the value that the proposal used',
  proposal: 'Proposal digest from the result of pm case propose; a different one refuses the selection',
  tuple: 'Id of a tuple, 64 hex characters; pm case coverage and packet list them',
  limit: 'Most rows of a page, 1 to 100, default 20',
  cursor: 'Where the next page starts, from the page before',
  budget: 'Most tokens of the answer, 1 to 8192, default 1600',
} as const;
/** The JSON that --input takes, by command; "-" reads it from stdin, at most 256 KiB. */
const INPUTS: Readonly<Record<string, string>> = {
  create: 'title, model {model_key, strength 1 or 2, subject_digest, factors [{factor_id, label, values [2..8], source_refs}]}; optional forbidden_tuples, mandatory_cases, related',
  record: 'outcome {execution_id, case_id, subject_digest, oracle_digest, result pass, fail or unresolved, reason, source_refs [{item_id, item_hash, field_pointer, content_digest}], observed_at, recorder}',
};
/** Register schema and host renderer contracts without durable activation side effects. */
export function register(api: ExtensionApi): void {
  api.registerItemTypes([{ name: 'CaseModel', folder: 'case-models', description: 'Constrained finite models' }]);
  api.registerItemFields([{ name: 'case_state', type: 'object', optional: true }]);
  const definitions = [
    ['create', [], ['id','input','op','budget?'], 'Create an immutable finite model', 'pm case create --id suite --input - --op birth'],
    ['propose', ['id'], ['max-cases?','budget?'], 'Propose a deterministic bounded cover', 'pm case propose suite --max-cases 32'],
    ['select', ['id'], ['proposal','max-cases?','revision','op','budget?'], 'Select the exact recomputed proposal', 'pm case select suite --proposal <digest> --max-cases 32 --revision <hash> --op plan'],
    ['record', ['id'], ['input','revision','op','budget?'], 'Append reported execution evidence', 'pm case record suite --input - --revision <hash> --op observation'],
    ['coverage', ['id'], ['budget?'], 'Count exact planned and observed obligations', 'pm case coverage suite'],
    ['explain', ['id'], ['tuple','budget?'], 'Explain feasibility and case witnesses', 'pm case explain suite --tuple <digest>'],
    ['packet', ['id'], ['limit?','cursor?','budget?'], 'Resume a revision-bound gap packet', 'pm case packet suite --limit 5 --budget 1600'],
  ] as const;
  for (const format of ['json','toon'] as const) api.registerRenderer(format, ctx => renderOutput(ctx.result, format).trimEnd(), { commands: definitions.map(([name]) => `case ${name}`) });
  for (const [name, args, names, description, example] of definitions) {
    const flags: FlagDefinition[] = names.map(entry => {
      const flag = entry.replace('?', ''), required = flag === entry;
      return flag === 'input'
        ? { long: '--input', value_type: 'string', value_name: flag, required, description: `JSON object with ${INPUTS[name]}; "-" reads it from stdin` }
        : { long: `--${flag}`, value_type: 'string', value_name: flag, required, description: OPTIONS[flag as keyof typeof OPTIONS] };
    });
    api.registerCommand(defineCommand({ ...(['propose','coverage','explain','packet'].includes(name) ? { read_output: { row_keys: [] } } : {}), name: `case ${name}`, description, intent: 'Preserve finite input-combination coverage as durable agent context', arguments: args.map(arg => ({ name: arg, required: true, description: 'Id of a case model, shown by pm list --all --type CaseModel' })), flags, examples: [example], run: ctx => runCommand(name, ctx) }));
  }
}
