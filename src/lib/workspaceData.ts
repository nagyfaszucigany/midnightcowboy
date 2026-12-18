import type {
  AppTemplateId,
  PaneType,
  QuickActionId,
  SecretEntry,
  WorkflowItem,
  WorkspaceFile,
} from '../types/workspace';

export const PANE_TITLES: Record<PaneType, string> = {
  agent: 'Agent',
  publishing: 'Publishing',
  preview: 'Preview',
  secrets: 'Secrets',
  database: 'Database',
  shell: 'Shell',
  userSettings: 'User Settings',
  workflows: 'Workflows',
  readme: 'README.md',
  codeEditor: 'Code Editor',
  developer: 'Developer',
};

export const PANE_DESCRIPTIONS: Record<PaneType, string> = {
  agent: 'Agent can make changes, review its work, and debug itself automatically.',
  publishing: 'Build and publish your app to a live endpoint.',
  preview: 'Preview your app in the browser before publishing.',
  secrets: 'Store sensitive information like API keys and environment variables.',
  database: 'Provision PostgreSQL, browse tables, and run SQL queries in your workspace.',
  shell: 'Run shell commands in your workspace terminal.',
  userSettings: 'Configure your workspace and account settings.',
  workflows: 'Automate tasks with configurable workflows.',
  readme: 'View and edit your project README file.',
  codeEditor: 'Edit your source code files.',
  developer: 'Access debugging tools, monitor resources, and manage your development environment.',
};

export const AGENT_SUGGESTIONS: string[][] = [
  [
    'Build an interactive Pomodoro timer with audio alerts',
    'Inspect main.py and add a FastAPI health endpoint',
  ],
  [
    'Create a responsive markdown notes app in index.html',
    'Set up SQLite persistence and explain the schema',
  ],
];

export const QUICK_ACTIONS: { id: QuickActionId; label: string; color: string }[] = [
  { id: 'secrets', label: 'Secrets', color: '#ffd60a' },
  { id: 'database', label: 'Database', color: '#0a84ff' },
  { id: 'newTab', label: 'New Tab', color: '#5e5ce6' },
];

export const DEFAULT_FILES: Record<string, WorkspaceFile> = {
  'index.html': {
    name: 'index.html',
    language: 'HTML',
    category: 'root',
    modifiedAt: 1,
    content: `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Workspace App</title>
    <link rel="stylesheet" href="styles.css" />
  </head>
  <body>
    <main class="card">
      <h1>Workspace IDE</h1>
      <p>Edit <code>index.html</code>, <code>styles.css</code>, <code>script.js</code>, or <code>main.py</code> to get started.</p>
      <button id="counterBtn" type="button">Clicks: <span id="counterVal">0</span></button>
    </main>
    <script src="script.js"></script>
  </body>
</html>
`,
  },
  'styles.css': {
    name: 'styles.css',
    language: 'CSS',
    category: 'root',
    modifiedAt: 1,
    content: `* {
  box-sizing: border-box;
}

body {
  margin: 0;
  min-height: 100vh;
  display: grid;
  place-items: center;
  font-family: Inter, system-ui, -apple-system, sans-serif;
  background: #0d1117;
  color: #f0f6fc;
}

.card {
  max-width: 460px;
  padding: 2rem;
  border-radius: 16px;
  background: #161b22;
  border: 1px solid #30363d;
  text-align: center;
}

button {
  margin-top: 1rem;
  padding: 0.6rem 1.2rem;
  border: 0;
  border-radius: 10px;
  background: #2f81f7;
  color: #ffffff;
  font-weight: 600;
  cursor: pointer;
}

button:hover {
  background: #1f6feb;
}
`,
  },
  'script.js': {
    name: 'script.js',
    language: 'JavaScript',
    category: 'root',
    modifiedAt: 1,
    content: `const btn = document.getElementById('counterBtn');
const val = document.getElementById('counterVal');
let count = 0;

if (btn && val) {
  btn.addEventListener('click', () => {
    count += 1;
    val.textContent = String(count);
    console.log('Counter clicked:', count);
  });
}
`,
  },
  'main.py': {
    name: 'main.py',
    language: 'Python',
    category: 'root',
    modifiedAt: 1,
    content: `import http.server
import os
import socketserver

PORT = int(os.environ.get("PORT", "3000"))

class Handler(http.server.SimpleHTTPRequestHandler):
    pass

if __name__ == "__main__":
    print(f"Serving workspace on port {PORT}", flush=True)
    with socketserver.TCPServer(("0.0.0.0", PORT), Handler) as httpd:
        httpd.serve_forever()
`,
  },
  'README.md': {
    name: 'README.md',
    language: 'Markdown',
    category: 'root',
    modifiedAt: 1,
    content: `# Workspace Starter

- **Preview**: Serves \`index.html\` locally or connects to open sandbox ports.
- **Run**: Starts your workspace entrypoint in the cloud sandbox.
- **Agent**: Inspects, edits, and runs commands in your workspace.
`,
  },
};

export const DEFAULT_SECRETS: SecretEntry[] = [];

export const DEFAULT_WORKFLOWS: WorkflowItem[] = [];

export interface AppTemplateOption {
  id: AppTemplateId;
  label: string;
  runtimeLabel: string;
  description: string;
  entryFile: string;
}

export const APP_TEMPLATES: AppTemplateOption[] = [
  {
    id: 'web',
    label: 'Web App',
    runtimeLabel: 'HTML / CSS / JS',
    description: 'Interactive browser app with live preview and hot bundle reload.',
    entryFile: 'index.html',
  },
  {
    id: 'python-server',
    label: 'Python Web Server',
    runtimeLabel: 'Python 3 · HTTP / FastAPI',
    description: 'Backend server entrypoint ready for API endpoints and live port preview.',
    entryFile: 'main.py',
  },
  {
    id: 'python-cli',
    label: 'Python Script',
    runtimeLabel: 'Python 3',
    description: 'Clean Python entrypoint for automation, data scripts, and CLI tools.',
    entryFile: 'main.py',
  },
  {
    id: 'node-server',
    label: 'Node.js App',
    runtimeLabel: 'Node.js',
    description: 'Node.js HTTP server with package.json start script on port 3000.',
    entryFile: 'index.js',
  },
  {
    id: 'blank',
    label: 'Blank Workspace',
    runtimeLabel: 'Empty',
    description: 'Minimal workspace starting with README.md so you or Agent can build from scratch.',
    entryFile: 'README.md',
  },
];

export function extractLanguagesFromFiles(files: Record<string, WorkspaceFile>): string[] {
  const seen = new Set<string>();
  for (const file of Object.values(files)) {
    if (file.language && file.language !== 'Text' && file.language !== 'Markdown') {
      seen.add(file.language);
    }
  }
  if (seen.size === 0 && Object.keys(files).length > 0) {
    seen.add('Markdown');
  }
  return Array.from(seen).slice(0, 4);
}

export function inferAppMetaFromFiles(
  files: Record<string, WorkspaceFile>,
): { name: string; description: string; template: AppTemplateId } {
  let name = 'Current Workspace';
  let description = 'Your active workspace project.';
  const readme = files['README.md']?.content;
  if (typeof readme === 'string') {
    const headingMatch = readme.match(/^#\s+([^\r\n]+)/m);
    if (headingMatch && headingMatch[1]?.trim()) {
      name = headingMatch[1].trim().slice(0, 60);
    }
    const lineMatch = readme
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith('#') && !l.startsWith('-') && !l.startsWith('*'));
    if (lineMatch) {
      description = lineMatch.slice(0, 140);
    }
  } else if (files['package.json']?.content) {
    try {
      const pkg = JSON.parse(files['package.json'].content) as {
        name?: unknown;
        description?: unknown;
      };
      if (typeof pkg.name === 'string' && pkg.name.trim()) {
        name = pkg.name.trim().slice(0, 60);
      }
      if (typeof pkg.description === 'string' && pkg.description.trim()) {
        description = pkg.description.trim().slice(0, 140);
      }
    } catch {
    }
  }

  let template: AppTemplateId = 'blank';
  if (files['index.html']) template = 'web';
  else if (files['package.json']) template = 'node-server';
  else if (files['main.py']) template = 'python-server';

  return { name, description, template };
}

export function buildFilesForTemplate(
  template: AppTemplateId,
  appName: string,
): Record<string, WorkspaceFile> {
  const now = Date.now();
  const safeTitle = appName.trim() || 'Untitled App';
  const slug = safeTitle
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'workspace-app';

  if (template === 'web') {
    return {
      'index.html': {
        name: 'index.html',
        language: 'HTML',
        category: 'root',
        modifiedAt: now,
        content: `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${safeTitle}</title>
    <link rel="stylesheet" href="styles.css" />
  </head>
  <body>
    <main class="shell">
      <h1>${safeTitle}</h1>
      <p>Edit <code>index.html</code>, <code>styles.css</code>, or <code>script.js</code> to build your app.</p>
      <button id="actionBtn" type="button">Clicks: <span id="actionCount">0</span></button>
    </main>
    <script src="script.js"></script>
  </body>
</html>
`,
      },
      'styles.css': {
        name: 'styles.css',
        language: 'CSS',
        category: 'root',
        modifiedAt: now,
        content: `* {
  box-sizing: border-box;
}

body {
  margin: 0;
  min-height: 100vh;
  display: grid;
  place-items: center;
  font-family: system-ui, -apple-system, sans-serif;
  background: #0d1117;
  color: #f0f6fc;
}

.shell {
  max-width: 480px;
  padding: 2rem;
  border-radius: 14px;
  background: #161b22;
  border: 1px solid #30363d;
  text-align: center;
}

button {
  margin-top: 1rem;
  padding: 0.65rem 1.25rem;
  border: 0;
  border-radius: 8px;
  background: #0a84ff;
  color: #ffffff;
  font-weight: 600;
  cursor: pointer;
}
`,
      },
      'script.js': {
        name: 'script.js',
        language: 'JavaScript',
        category: 'root',
        modifiedAt: now,
        content: `const btn = document.getElementById('actionBtn');
const countEl = document.getElementById('actionCount');
let count = 0;

if (btn && countEl) {
  btn.addEventListener('click', () => {
    count += 1;
    countEl.textContent = String(count);
  });
}
`,
      },
      'README.md': {
        name: 'README.md',
        language: 'Markdown',
        category: 'root',
        modifiedAt: now,
        content: `# ${safeTitle}

Interactive web application created in Workspace IDE.
`,
      },
    };
  }

  if (template === 'python-server') {
    return {
      'main.py': {
        name: 'main.py',
        language: 'Python',
        category: 'root',
        modifiedAt: now,
        content: `import http.server
import json
import os
import socketserver

PORT = int(os.environ.get("PORT", "3000"))


class AppHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/health":
            payload = json.dumps({"ok": True, "app": "${safeTitle}"}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(payload)
            return

        html = f"""<!doctype html>
<html>
  <head><meta charset="utf-8"><title>${safeTitle}</title></head>
  <body style="font-family:system-ui,sans-serif;padding:2rem;">
    <h1>${safeTitle}</h1>
    <p>Python server running on port {PORT}.</p>
  </body>
</html>""".encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.end_headers()
        self.wfile.write(html)


if __name__ == "__main__":
    print(f"Starting ${safeTitle} on port {PORT}", flush=True)
    with socketserver.TCPServer(("0.0.0.0", PORT), AppHandler) as httpd:
        httpd.serve_forever()
`,
      },
      'requirements.txt': {
        name: 'requirements.txt',
        language: 'Text',
        category: 'packager',
        modifiedAt: now,
        content: '',
      },
      'README.md': {
        name: 'README.md',
        language: 'Markdown',
        category: 'root',
        modifiedAt: now,
        content: `# ${safeTitle}

Python web server running on port 3000.
`,
      },
    };
  }

  if (template === 'python-cli') {
    return {
      'main.py': {
        name: 'main.py',
        language: 'Python',
        category: 'root',
        modifiedAt: now,
        content: `def main() -> None:
    print("${safeTitle} ready.")


if __name__ == "__main__":
    main()
`,
      },
      'README.md': {
        name: 'README.md',
        language: 'Markdown',
        category: 'root',
        modifiedAt: now,
        content: `# ${safeTitle}

Python script workspace. Press Run to execute \`main.py\`.
`,
      },
    };
  }

  if (template === 'node-server') {
    return {
      'package.json': {
        name: 'package.json',
        language: 'JSON',
        category: 'packager',
        modifiedAt: now,
        content: `${JSON.stringify(
          {
            name: slug,
            version: '1.0.0',
            private: true,
            type: 'module',
            scripts: {
              start: 'node index.js',
            },
          },
          null,
          2,
        )}\n`,
      },
      'index.js': {
        name: 'index.js',
        language: 'JavaScript',
        category: 'root',
        modifiedAt: now,
        content: `import http from 'node:http';

const port = Number(process.env.PORT) || 3000;

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, app: ${JSON.stringify(safeTitle)} }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(\`<!doctype html><html><body style="font-family:system-ui,sans-serif;padding:2rem;"><h1>${safeTitle}</h1><p>Node.js server listening on port \${port}.</p></body></html>\`);
});

server.listen(port, '0.0.0.0', () => {
  console.log(\`${safeTitle} listening on http://0.0.0.0:\${port}\`);
});
`,
      },
      'README.md': {
        name: 'README.md',
        language: 'Markdown',
        category: 'root',
        modifiedAt: now,
        content: `# ${safeTitle}

Node.js server application. Press Run to launch \`npm start\`.
`,
      },
    };
  }

  return {
    'README.md': {
      name: 'README.md',
      language: 'Markdown',
      category: 'root',
      modifiedAt: now,
      content: `# ${safeTitle}

Blank workspace ready for your files or Agent prompts.
`,
    },
  };
}

