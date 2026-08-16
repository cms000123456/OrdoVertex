import * as vm from 'vm';
import * as fs from 'fs';
import * as path from 'path';
import { PythonShell } from 'python-shell';
import logger from '../utils/logger';
import { getErrorMessage } from './error-helper';

/**
 * Secure Code Sandbox for OrdoVertex
 * 
 * This module provides sandboxed execution environments for JavaScript and Python
 * code within workflow nodes. It restricts access to system resources and prevents
 * code injection attacks.
 * 
 * Security measures:
 * - JavaScript: Uses Node.js vm module with isolated context (no Node.js APIs)
 * - Python: Uses restricted execution with import whitelist
 * - Static analysis: Blocks dangerous code patterns before execution
 * - Resource limits: Timeout and memory constraints
 * 
 * NOTE: vm2 was considered but has known security vulnerabilities. We use Node.js
 * built-in vm module. IMPORTANT: node:vm is NOT a security boundary per the
 * Node.js documentation — host-realm objects passed into the context can be
 * used to reach the host Function constructor. The primary mitigation is that
 * code/pythonCode node parameters are never template-resolved (see executor.ts
 * NO_TEMPLATE_PARAMS), so unauthenticated webhook input cannot inject source
 * into the sandbox. For true isolation, code execution should move to a
 * separate process with no host realm references (future work).
 */

// Maximum execution time in milliseconds
const EXECUTION_TIMEOUT = 30000; // 30 seconds

// Maximum output size to prevent memory exhaustion
const MAX_OUTPUT_SIZE = 10 * 1024 * 1024; // 10 MB

// Dangerous patterns to block in JavaScript
const BLOCKED_JS_PATTERNS = [
  // File system access
  /require\s*\(\s*['"`](fs|path|child_process|os|crypto|http|https|net|dgram|tls|url|cluster|worker_threads|stream|events|buffer|util|querystring|url)['"`]\s*\)/i,
  // Global object access that could escape sandbox
  /\b(process|global|globalThis|window|document|navigator|__dirname|__filename|module|exports|require)\b/,
  // Eval and similar
  /\b(eval|Function|setTimeout|setInterval|clearTimeout|clearInterval)\s*\(/,
  // Prototype pollution and constructor-based sandbox escapes
  /__proto__|constructor\s*\[\s*['"`]prototype['"`]\s*\]/i,
  // Block bare constructor access off host objects (Error.constructor etc.)
  /\.constructor\b/,
  // Dangerous constructors
  /new\s+(Process|ChildProcess|Server|Socket|Agent|Worker)/i,
  // VM escape attempts
  /\barguments\s*\.\s*callee\b/,
  /\)\s*\{\s*\[\s*native\s+code\s*\]/i,
];

// Dangerous patterns to block in Python
const BLOCKED_PYTHON_PATTERNS = [
  // File operations
  /\b(open|file|read|write|os\.path|pathlib|shutil)\s*\(/i,
  // System commands
  /\b(os|sys|subprocess|commands|pty|popen|spawn|system|platform|pwd|grp|spwd)\b/i,
  // Network
  /\b(socket|urllib|http|ftp|smtp|requests|httpx|aiohttp|websocket|ssl|certifi)\b/i,
  // Code execution
  /\b(eval|exec|compile|__import__|importlib|runpy|code|codeop)\b/i,
  // Dangerous builtins
  /__builtins__|__class__|__base__|__subclasses__|__mro__|__globals__/,
  // File paths
  /\/etc\/passwd|\/etc\/shadow|\/proc\/|\/sys\/|\/var\/run\/|\/home\/|\/root\//,
  // Environment access
  /os\.environ|sys\.argv|sys\.path/,
];

// Allowed Python imports (whitelist approach)
const ALLOWED_PYTHON_MODULES = [
  'json',
  'math',
  'random',
  'datetime',
  'time',
  're',
  'string',
  'collections',
  'itertools',
  'functools',
  'statistics',
  'decimal',
  'fractions',
  'numbers',
  'typing',
  'hashlib', // Limited - only for hashing, not for file operations
  'base64',
  'uuid',
  'copy',
  'pprint',
  'types',
  'enum',
  'dataclasses',
  'abc',
  'textwrap',
  'bisect',
  'heapq',
];

/**
 * Validates JavaScript code for dangerous patterns
 */
export function validateJavaScriptCode(code: string): { valid: boolean; error?: string } {
  if (!code || code.trim().length === 0) {
    return { valid: true };
  }

  for (const pattern of BLOCKED_JS_PATTERNS) {
    if (pattern.test(code)) {
      return {
        valid: false,
        error: `Security violation: Code contains blocked pattern. File system, network, and system access are not allowed.`,
      };
    }
  }

  return { valid: true };
}

/**
 * Validates Python code for dangerous patterns
 */
export function validatePythonCode(code: string): { valid: boolean; error?: string } {
  if (!code || code.trim().length === 0) {
    return { valid: true };
  }

  for (const pattern of BLOCKED_PYTHON_PATTERNS) {
    if (pattern.test(code)) {
      return {
        valid: false,
        error: `Security violation: Code contains blocked pattern. File system, network, and system access are not allowed.`,
      };
    }
  }

  return { valid: true };
}

// Bootstrap run INSIDE the vm context. It uses only the context's own realm
// intrinsics (globalThis.JSON, Array, etc.) to build `items`, `$` and a
// log-buffering `console`. Crucially it introduces NO host-realm object into
// the sandbox, so every `.constructor` chain a user can reach stays within the
// sandbox realm — where `Function` builds functions whose global is the
// sandbox global (no `process`, no `require`), not the host's.
const SANDBOX_BOOTSTRAP = `
  (function () {
    var g = globalThis;
    var items = g.JSON.parse(g.__itemsJson);
    delete g.__itemsJson;
    g.items = items;
    g.__logs = [];
    var record = function (level) {
      return function () {
        var parts = [];
        for (var i = 0; i < arguments.length; i++) {
          var a = arguments[i];
          try { parts.push(typeof a === 'string' ? a : g.JSON.stringify(a)); }
          catch (e) { parts.push(String(a)); }
        }
        if (g.__logs.length < 1000) g.__logs.push(level + ':' + parts.join(' '));
      };
    };
    g.console = { log: record('log'), info: record('info'), warn: record('warn'), error: record('error') };
    g.$ = {
      item: function (index) { var it = items[index || 0]; return (it && it.json) || {}; },
      all: function () { return items; },
      first: function () { var it = items[0]; return (it && it.json) || {}; },
      last: function () { var it = items[items.length - 1]; return (it && it.json) || {}; },
    };
  })();
`;

/**
 * Creates a secure context for JavaScript execution.
 *
 * SECURITY: node:vm is NOT a security boundary when host-realm objects are
 * placed into the context — any host object exposes the host `Function`
 * constructor via `.constructor` (dot OR bracket access), and host `Function`
 * builds code whose global is the host global, reaching `process` and every
 * secret in the API process. The previous implementation injected host
 * constructors (Error, Promise, Array, ...) and host helper objects, so
 * `Error['constructor']('return this.process')()` escaped.
 *
 * This version injects NO host object. It starts from an empty context — which
 * already owns a full set of realm intrinsics (Date, Array, Object, Error,
 * Promise, Math, JSON, parseInt, ...) — and runs a bootstrap that builds
 * `items`, `$` and a buffering `console` using only those in-realm intrinsics.
 * `items` crosses the boundary as a JSON string (a primitive), so no host
 * reference enters the sandbox. A user reaching `Error['constructor']` now gets
 * the sandbox realm's Function, whose global has no `process`.
 *
 * This is defense-in-depth beneath the primary mitigation in executor.ts
 * (code/pythonCode params are never template-resolved).
 */
function createSecureContext(items: any[]): any {
  const context: any = { __itemsJson: JSON.stringify(items ?? []) };
  vm.createContext(context);
  // Build in-realm helpers. Bounded time; this is our own trusted bootstrap.
  vm.runInContext(SANDBOX_BOOTSTRAP, context, { timeout: 1000, displayErrors: false } as any);
  return context;
}

/** Flush buffered sandbox console output to the host logger after execution. */
function flushSandboxLogs(context: any): void {
  const logs = context?.__logs;
  if (Array.isArray(logs)) {
    for (const line of logs) logger.info('[Code Node]', String(line));
  }
}

/**
 * Executes JavaScript code in a secure sandbox using Node.js vm module
 */
export function executeSandboxedJavaScript(
  code: string,
  items: any[],
  options: { timeout?: number; executeOnce?: boolean } = {}
): { success: boolean; output: any[]; error?: string } {
  const timeout = options.timeout || EXECUTION_TIMEOUT;
  const executeOnce = options.executeOnce || false;
  const inputItems = executeOnce ? [items[0] || { json: {} }] : items;

  // Validate code first
  const validation = validateJavaScriptCode(code);
  if (!validation.valid) {
    return { success: false, output: [], error: validation.error };
  }

  try {
    // Create secure context
    const context = createSecureContext(inputItems);

    // Wrap user code to capture return value
    // We wrap in an IIFE to capture the return value properly
    const wrappedCode = `
      (function() {
        "use strict";
        ${code}
      })()
    `;

    // Create script with timeout
    const script = new vm.Script(wrappedCode, {
      timeout,
      displayErrors: false,
    } as any);

    // Execute in isolated context
    const result = script.runInContext(context, {
      timeout,
      displayErrors: false,
    });

    // Surface any buffered console output to the host logger.
    flushSandboxLogs(context);

    // Handle promises (reject them - async not supported). The result is a
    // sandbox-realm value, so a cross-realm `instanceof host Promise` would
    // miss it — detect any thenable instead.
    if (result && typeof (result as any).then === 'function') {
      return {
        success: false,
        output: [],
        error: 'Async/await and Promises are not supported in Code node for security reasons. Use synchronous code only.',
      };
    }

    // Normalize result
    let output: any[];
    if (Array.isArray(result)) {
      output = result.map((item: any) => {
        if (item && typeof item === 'object') {
          if (item.json) return item;
          return { json: item };
        }
        return { json: { value: item } };
      });
    } else if (result && typeof result === 'object') {
      if (result.json) {
        output = [result];
      } else {
        output = [{ json: result }];
      }
    } else if (result !== undefined) {
      output = [{ json: { value: result } }];
    } else {
      // If no explicit return, return empty result
      output = [{ json: {} }];
    }

    // Check output size to prevent memory exhaustion
    const outputSize = JSON.stringify(output).length;
    if (outputSize > MAX_OUTPUT_SIZE) {
      return {
        success: false,
        output: [],
        error: `Output size (${outputSize} bytes) exceeds maximum allowed (${MAX_OUTPUT_SIZE} bytes)`,
      };
    }

    return { success: true, output };
  } catch (error: unknown) {
    // Sanitize error message to not leak implementation details
    let errorMessage = getErrorMessage(error);

    // Replace specific error patterns with generic messages
    if (errorMessage.includes('timeout') || errorMessage.includes('Timeout')) {
      errorMessage = `Code execution timed out after ${timeout}ms`;
    } else if (errorMessage.includes('Script execution')) {
      errorMessage = 'Code execution failed';
    }

    return {
      success: false,
      output: [],
      error: `Execution error: ${errorMessage}`,
    };
  }
}

/**
 * Executes Python code with restrictions
 */
export function executeSandboxedPython(
  code: string,
  items: any[],
  options: { timeout?: number; executeOnce?: boolean } = {}
): Promise<{ success: boolean; output: any[]; error?: string }> {
  const timeout = options.timeout || EXECUTION_TIMEOUT;
  const executeOnce = options.executeOnce || false;
  const inputData = executeOnce ? [items[0] || { json: {} }] : items;

  // Validate code first
  const validation = validatePythonCode(code);
  if (!validation.valid) {
    return Promise.resolve({ success: false, output: [], error: validation.error });
  }

  // Write input data to a temp JSON file to avoid string interpolation attacks
  const inputFileName = `ordovertex_input_${Date.now()}_${Math.random().toString(36).slice(2)}.json`;
  const inputFilePath = path.join('/tmp', inputFileName);
  fs.writeFileSync(inputFilePath, JSON.stringify(inputData), 'utf8');

  // The wrapper is written to a UNIQUE, private script file and that file is
  // executed — the previous code ran a fixed `/tmp/script.py` that was never
  // written (so every Python run failed) and, being a predictable world-
  // writable path, was a local code-execution vector. Random name + 0600.
  const scriptFileName = `ordovertex_script_${Date.now()}_${Math.random().toString(36).slice(2)}.py`;
  const scriptFilePath = path.join('/tmp', scriptFileName);

  // Do NOT hand the child process the API's secrets. The parent env carries
  // JWT_SECRET / ENCRYPTION_KEY / DATABASE_URL etc.; a sandboxed Python node
  // has no business seeing them. Pass a minimal allow-listed env instead.
  const scrubbedEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    LANG: process.env.LANG,
    LC_ALL: process.env.LC_ALL,
    PYTHONIOENCODING: 'utf-8',
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONPATH: '',
  };

  const cleanupTempFiles = () => {
    try { fs.unlinkSync(inputFilePath); } catch {}
    try { fs.unlinkSync(scriptFilePath); } catch {}
  };

  return new Promise((resolve) => {
    // Create a restricted Python script with security wrapper
    const allowedModulesStr = ALLOWED_PYTHON_MODULES.join(', ');
    
    const pythonScript = `
# SECURITY WRAPPER - Restricted Execution Environment
import sys
import json

# Read input data FIRST, while the real open() is still available. (The old
# wrapper disabled open() before this read and also indexed __builtins__ as a
# dict when it is a module in __main__, so it raised before any user code ran.)
input_file_path = sys.argv[1] if len(sys.argv) > 1 else None
if input_file_path:
    with open(input_file_path, 'r') as _f:
        items = json.load(_f)
else:
    items = []

# Remove dangerous modules from sys.modules if present
for mod in ['os', 'sys', 'subprocess', 'socket', 'urllib', 'http', 'ftplib', 'smtplib', 'ssl', 'ctypes', 'mmap', 'code', 'codeop', 'runpy', 'importlib']:
    if mod in sys.modules:
        del sys.modules[mod]

# Limit builtins to safe subset only
allowed_builtins = [
    'abs', 'all', 'any', 'ascii', 'bin', 'bool', 'bytearray', 'bytes',
    'callable', 'chr', 'classmethod', 'complex', 'delattr', 'dict', 'dir',
    'divmod', 'enumerate', 'filter', 'float', 'format', 'frozenset',
    'globals', 'hasattr', 'hash', 'help', 'hex', 'id',
    'input', 'int', 'isinstance', 'issubclass', 'iter', 'len', 'list',
    'locals', 'map', 'max', 'memoryview', 'min', 'next', 'object',
    'oct', 'ord', 'pow', 'print', 'property', 'range', 'repr',
    'reversed', 'round', 'set', 'setattr', 'slice', 'sorted',
    'staticmethod', 'str', 'sum', 'super', 'tuple', 'type', 'vars', 'zip'
]

# __builtins__ is a module in __main__ but a dict when imported — normalize.
_bi = __builtins__ if isinstance(__builtins__, dict) else vars(__builtins__)

# Create restricted builtins
safe_builtins = {name: _bi[name] for name in allowed_builtins if name in _bi}

# Disable file operations (after input has been read) by overriding open
class DisabledIO:
    def __init__(self, *args, **kwargs):
        raise IOError("File operations are disabled in Code node")

safe_builtins['open'] = DisabledIO

# Replace builtins completely
__builtins__ = safe_builtins

# Helper functions for data access
def get_item(index=0):
    return items[index]['json'] if index < len(items) else {}

def get_all():
    return items

def get_first():
    return items[0]['json'] if items else {}

def get_last():
    return items[-1]['json'] if items else {}

# User code execution
try:
${code.split('\n').map(line => '    ' + line).join('\n')}
    
    # Capture results
    output_data = None
    if 'results' in dir():
        output_data = results
    elif 'result' in dir():
        output_data = result
    
    # Output with markers
    print("___ORDOVERTEX_OUTPUT_START___")
    print(json.dumps(output_data))
    print("___ORDOVERTEX_OUTPUT_END___")
    
except Exception as e:
    print("___ORDOVERTEX_ERROR___")
    print(str(e))
    print("___ORDOVERTEX_ERROR_END___")
`;

    let output = '';
    let errorOutput = '';
    let jsonResult: any = null;
    let hasError = false;
    let isFinished = false;
    let pyshell: PythonShell | null = null;

    // Set up timeout
    const timeoutId = setTimeout(() => {
      if (!isFinished) {
        isFinished = true;
        // Kill the child so untrusted code cannot outlive the timeout.
        try { pyshell?.kill('SIGKILL'); } catch {}
        // Clean up temp file on timeout
        cleanupTempFiles();
        resolve({
          success: false,
          output: [],
          error: `Python execution timed out after ${timeout}ms`,
        });
      }
    }, timeout);

    try {
      // Persist the wrapper to its unique private file, then execute THAT file.
      fs.writeFileSync(scriptFilePath, pythonScript, { encoding: 'utf8', mode: 0o600 });

      pyshell = new PythonShell(scriptFileName, {
        mode: 'text',
        pythonPath: 'python3',
        scriptPath: '/tmp',
        args: [inputFilePath],
        env: scrubbedEnv,
      });

      pyshell.on('message', (message: string) => {
        if (isFinished) return;
        output += message + '\n';

        if (message.includes('___ORDOVERTEX_ERROR___')) {
          hasError = true;
        } else if (hasError && message.includes('___ORDOVERTEX_ERROR_END___')) {
          hasError = false;
        } else if (hasError) {
          errorOutput += message + '\n';
        } else if (message.includes('___ORDOVERTEX_OUTPUT_START___')) {
          jsonResult = 'pending';
        } else if (jsonResult === 'pending' && message.includes('___ORDOVERTEX_OUTPUT_END___')) {
          jsonResult = 'done';
        } else if (jsonResult === 'pending') {
          try {
            jsonResult = JSON.parse(message);
          } catch (e) {
            // Not valid JSON yet
          }
        }
      });

      pyshell.on('stderr', (stderr: string) => {
        if (!isFinished) {
          errorOutput += stderr + '\n';
        }
      });

      pyshell.on('error', (err: Error) => {
        if (isFinished) return;
        isFinished = true;
        clearTimeout(timeoutId);
        cleanupTempFiles();
        resolve({
          success: false,
          output: [],
          error: `Python execution error: ${getErrorMessage(err)}`,
        });
      });

      pyshell.on('close', () => {
        if (isFinished) return;
        isFinished = true;
        clearTimeout(timeoutId);
        cleanupTempFiles();

        if (errorOutput && !jsonResult) {
          resolve({
            success: false,
            output: [],
            error: `Python error: ${errorOutput.substring(0, 500)}`,
          });
          return;
        }

        // Normalize result
        let finalOutput: any[];

        if (jsonResult && typeof jsonResult === 'object') {
          if (Array.isArray(jsonResult)) {
            finalOutput = jsonResult.map((item: any) => {
              if (item && typeof item === 'object') {
                if (item.json) return item;
                return { json: item };
              }
              return { json: { value: item } };
            });
          } else {
            if (jsonResult.json) {
              finalOutput = [jsonResult];
            } else {
              finalOutput = [{ json: jsonResult }];
            }
          }
        } else {
          finalOutput = [{ json: { value: jsonResult } }];
        }

        // Check output size
        const outputSize = JSON.stringify(finalOutput).length;
        if (outputSize > MAX_OUTPUT_SIZE) {
          resolve({
            success: false,
            output: [],
            error: `Output size (${outputSize} bytes) exceeds maximum allowed (${MAX_OUTPUT_SIZE} bytes)`,
          });
          return;
        }

        resolve({ success: true, output: finalOutput });
      });

      // The script runs as a file (with the input path as argv[1]); there is
      // no stdin protocol, so just close the input stream.
      pyshell.end((err: unknown) => { if (err) logger.error(getErrorMessage(err)); });
    } catch (error: unknown) {
      if (!isFinished) {
        isFinished = true;
        clearTimeout(timeoutId);
        cleanupTempFiles();
        resolve({
          success: false,
          output: [],
          error: `Failed to start Python execution: ${getErrorMessage(error)}`,
        });
      }
    }
  });
}

/**
 * Check if a workflow contains code nodes (for admin approval)
 */
export function workflowContainsCodeNodes(workflow: any): boolean {
  if (!workflow || !workflow.nodes) return false;

  return workflow.nodes.some((node: any) => {
    return node.type === 'code' || node.type === 'function' || node.type === 'script';
  });
}

/**
 * Sanitize code output to prevent data exfiltration
 */
export function sanitizeCodeOutput(output: any[]): any[] {
  return output.map(item => {
    if (!item || typeof item !== 'object') return { json: { value: item } };
    
    // Deep clone and sanitize
    const sanitized = JSON.parse(JSON.stringify(item, (key, value) => {
      // Remove functions and undefined values
      if (typeof value === 'function') return undefined;
      if (typeof value === 'undefined') return null;
      return value;
    }));

    return sanitized;
  });
}
