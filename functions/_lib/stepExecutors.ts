import { adminGraphQL } from './hasura';
import { assertPublicUrl } from './safeUrl';
interface StepExecutionResult {
  output: Record<string, any>;
  nextStepOrder?: number;
}

const TEMPLATE_RE = /\{\{\s*previousOutput((?:\.[A-Za-z0-9_]+)*)\s*\}\}/g;

export function interpolate(template: string, previousOutput: any): string {
  return template.replace(TEMPLATE_RE, (_match, path: string) => {
    let value = previousOutput;
    if (path) {
      for (const key of path.slice(1).split('.')) {
        if (
          value === null ||
          typeof value !== 'object' ||
          !Object.prototype.hasOwnProperty.call(value, key)
        ) {
          throw new Error(`Template field not found: previousOutput${path}`);
        }
        value = value[key];
      }
    }
    return typeof value === 'string' ? value : JSON.stringify(value ?? '');
  });
}

interface LlmCallResult {
  output: Record<string, any>;
}

async function executeLlmCall(
  step: any,
  context: { previousOutput: any },
): Promise<LlmCallResult> {
  const { prompt, model, systemPrompt, temperature } = step.config ?? {};

  if (!prompt) {
    throw new Error('llm_call step is missing required config field: prompt');
  }

  const interpolatedPrompt = interpolate(prompt, context.previousOutput);

  const messages: { role: string; content: string }[] = [];
  if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
  messages.push({ role: 'user', content: interpolatedPrompt });

  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
    },
    body: JSON.stringify({
      model: model ?? 'openai/gpt-oss-20b',
      messages,
      temperature: temperature ?? 0.7,
    }),
  });

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`Groq API error (${res.status}): ${errBody}`);
  }

  const json = await res.json();
  const content = json.choices?.[0]?.message?.content;

  if (!content) {
    throw new Error('Groq response missing expected content field');
  }

  return { output: { text: content, model: json.model, usage: json.usage } };
}

interface HttpRequestResult {
  output: Record<string, any>;
}

function interpolateDeep(value: any, previousOutput: any): any {
  if (typeof value === 'string') return interpolate(value, previousOutput);
  if (Array.isArray(value))
    return value.map((v) => interpolateDeep(v, previousOutput));
  if (value && typeof value === 'object') {
    const result: Record<string, any> = {};
    for (const key of Object.keys(value)) {
      result[key] = interpolateDeep(value[key], previousOutput);
    }
    return result;
  }
  return value;
}

async function executeHttpRequest(
  step: any,
  context: { previousOutput: any },
): Promise<HttpRequestResult> {
  const { url, method, headers, body, timeoutMs } = step.config ?? {};

  if (!url) {
    throw new Error('http_request step is missing required config field: url');
  }

  const interpolatedUrl = interpolate(url, context.previousOutput);
  await assertPublicUrl(interpolatedUrl);

  let requestBody: string | undefined;
  if (body !== undefined) {
    const interpolatedBody = interpolateDeep(body, context.previousOutput);
    requestBody =
      typeof interpolatedBody === 'string'
        ? interpolatedBody
        : JSON.stringify(interpolatedBody);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs ?? 10000);

  let res: Response;
  try {
    res = await fetch(interpolatedUrl, {
      method: method ?? 'GET',
      headers: headers ?? {},
      body: requestBody,
      signal: controller.signal,
      redirect: 'manual',
    });
  } catch (err: any) {
    if (err.name === 'AbortError') {
      throw new Error(`http_request timed out after ${timeoutMs ?? 10000}ms`);
    }
    throw new Error(`http_request failed: ${err.message}`);
  } finally {
    clearTimeout(timeout);
  }

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`http_request received ${res.status}: ${errBody}`);
  }

  const contentType = res.headers.get('content-type') ?? '';
  const responseBody = contentType.includes('application/json')
    ? await res.json()
    : await res.text();

  const responseHeaders: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    responseHeaders[key] = value;
  });

  return {
    output: {
      status: res.status,
      body: responseBody,
      headers: responseHeaders,
    },
  };
}

interface NotifyResult {
  output: Record<string, any>;
}

async function executeNotify(
  step: any,
  context: { previousOutput: any },
): Promise<NotifyResult> {
  const { url, message } = step.config ?? {};

  if (!url) {
    throw new Error('notify step is missing required config field: url');
  }
  if (!message) {
    throw new Error('notify step is missing required config field: message');
  }

  const interpolatedMessage = interpolate(message, context.previousOutput);

  const httpStep = {
    type: 'http_request',
    config: {
      url,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { text: interpolatedMessage },
    },
  };

  const result = await executeHttpRequest(httpStep, context);
  return {
    output: {
      notified: true,
      message: interpolatedMessage,
      response: result.output,
    },
  };
}

function getField(obj: any, path: string): any {
  return path
    .split('.')
    .reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);
}

function evaluateCondition(
  fieldValue: any,
  operator: string,
  target: any,
): boolean {
  switch (operator) {
    case 'equals':
      return fieldValue === target;
    case 'notEquals':
      return fieldValue !== target;
    case 'contains':
      return (
        typeof fieldValue === 'string' && fieldValue.includes(String(target))
      );
    case 'greaterThan':
      return Number(fieldValue) > Number(target);
    case 'lessThan':
      return Number(fieldValue) < Number(target);
    default:
      throw new Error(`Unknown conditional_branch operator: ${operator}`);
  }
}

async function executeConditionalBranch(
  step: any,
  context: { previousOutput: any },
): Promise<StepExecutionResult> {
  const { field, operator, value, jumpToStepOnFalse } = step.config ?? {};

  if (!field || !operator) {
    throw new Error(
      'conditional_branch step requires config fields: field, operator',
    );
  }

  const fieldValue = getField(context.previousOutput, field);
  const conditionMet = evaluateCondition(fieldValue, operator, value);

  const result: StepExecutionResult = {
    output: { conditionMet, field, fieldValue, operator, value },
  };

  if (!conditionMet && jumpToStepOnFalse != null) {
    result.nextStepOrder = jumpToStepOnFalse;
  }

  return result;
}

const INSERT_WORKFLOW_OUTPUT = `
  mutation InsertWorkflowOutput($workflow_run_id: uuid!, $key: String!, $value: jsonb) {
    insert_workflow_outputs_one(object: {
      workflow_run_id: $workflow_run_id,
      key: $key,
      value: $value
    }) { id }
  }
`;

interface DbWriteResult {
  output: Record<string, any>;
}

async function executeDbWrite(
  step: any,
  context: { previousOutput: any; workflowRunId: string },
): Promise<DbWriteResult> {
  const { key, value } = step.config ?? {};

  if (!key) {
    throw new Error('db_write step is missing required config field: key');
  }

  const interpolatedValue =
    value === '{{previousOutput}}'
      ? context.previousOutput
      : interpolateDeep(value, context.previousOutput);

  const result = await adminGraphQL<any>(INSERT_WORKFLOW_OUTPUT, {
    workflow_run_id: context.workflowRunId,
    key,
    value: interpolatedValue,
  });

  return {
    output: { written: true, id: result.insert_workflow_outputs_one.id, key },
  };
}

export async function executeStep(
  step: any,
  context: { previousOutput: any; workflowRunId: string },
): Promise<StepExecutionResult> {
  switch (step.type) {
    case 'llm_call':
      return executeLlmCall(step, context);
    case 'http_request':
      return executeHttpRequest(step, context);
    case 'db_write':
      return executeDbWrite(step, context);
    case 'notify':
      return executeNotify(step, context);
    case 'conditional_branch':
      return executeConditionalBranch(step, context);
    default:
      throw new Error(`Unknown step type: ${step.type}`);
  }
}
