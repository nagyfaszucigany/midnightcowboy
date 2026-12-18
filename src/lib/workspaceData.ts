import type {
  AppTemplateId,
  PaneType,
  QuickActionId,
  SecretEntry,
  WorkflowItem,
  WorkspaceFile,
} from '../types/workspace';

export const PANE_TITLES: Record<PaneType, string> = {
  agent: 'Ügynök',
  publishing: 'Publikálás',
  preview: 'Előnézet',
  secrets: 'Titkok',
  database: 'Adatbázis',
  shell: 'Terminál',
  userSettings: 'Beállítások',
  workflows: 'Munkafolyamatok',
  readme: 'README.md',
  codeEditor: 'Kódszerkesztő',
  developer: 'Fejlesztő',
};

export const PANE_DESCRIPTIONS: Record<PaneType, string> = {
  agent: 'Az Ügynök módosításokat végez, ellenőrzi a munkáját, és automatikusan hibát keres.',
  publishing: 'Buildeld és publikáld az alkalmazásod egy élő végpontra.',
  preview: 'Nézd meg az alkalmazásod élő előnézetét a böngészőben publikálás előtt.',
  secrets: 'Tárolj biztonságosan érzékeny adatokat, például API-kulcsokat és környezeti változókat.',
  database: 'Hozz létre PostgreSQL adatbázist, böngéssz táblákat és futtass SQL-lekérdezéseket.',
  shell: 'Futtass parancsokat a munkaterület termináljában.',
  userSettings: 'Szabd testre a munkaterület és a szerkesztő beállításait.',
  workflows: 'Automatizálj feladatokat testreszabható munkafolyamatokkal.',
  readme: 'Tekintsd meg és szerkeszd a projekt README fájlját.',
  codeEditor: 'Szerkeszd a forráskódfájljaidat.',
  developer: 'Hibakereső eszközök, erőforrás-figyelés és fejlesztői környezet kezelése.',
};

export const AGENT_SUGGESTIONS: string[][] = [
  [
    'Készíts egy interaktív Pomodoro időzítőt hangjelzéssel',
    'Vizsgáld meg a main.py fájlt és adj hozzá egy FastAPI health végpontot',
  ],
  [
    'Készíts egy reszponzív Markdown jegyzetelő appot az index.html-ben',
    'Állíts be SQLite adattárolást és magyarázd el a sémát',
  ],
];

export const QUICK_ACTIONS: { id: QuickActionId; label: string; color: string }[] = [
  { id: 'secrets', label: 'Titkok', color: '#ffd60a' },
  { id: 'database', label: 'Adatbázis', color: '#0a84ff' },
  { id: 'newTab', label: 'Új lap', color: '#5e5ce6' },
];

export const DEFAULT_FILES: Record<string, WorkspaceFile> = {
  'index.html': {
    name: 'index.html',
    language: 'HTML',
    category: 'root',
    modifiedAt: 1,
    content: `<!doctype html>
<html lang="hu">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Munkaterület App</title>
    <link rel="stylesheet" href="styles.css" />
  </head>
  <body>
    <main class="card">
      <h1>Workspace IDE</h1>
      <p>Kezdéshez szerkeszd az <code>index.html</code>, <code>styles.css</code>, <code>script.js</code> vagy <code>main.py</code> fájlt.</p>
      <button id="counterBtn" type="button">Kattintások: <span id="counterVal">0</span></button>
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
    content: `# Kezdő munkaterület

- **Előnézet**: Lokálisan jeleníti meg az \`index.html\` fájlt vagy csatlakozik a megnyitott sandbox portokhoz.
- **Futtatás**: Elindítja a munkaterület belépési pontját a felhős sandboxban.
- **Ügynök**: Átnézi, szerkeszti a fájlokat és parancsokat futtat a munkaterületeden.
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
    label: 'Webalkalmazás',
    runtimeLabel: 'HTML / CSS / JS',
    description: 'Interaktív böngészős alkalmazás élő előnézettel és gyors frissítéssel.',
    entryFile: 'index.html',
  },
  {
    id: 'python-server',
    label: 'Python webszerver',
    runtimeLabel: 'Python 3 · HTTP / FastAPI',
    description: 'Backend szerver belépési pont API-végpontokhoz és élő portos előnézethez.',
    entryFile: 'main.py',
  },
  {
    id: 'python-cli',
    label: 'Python szkript',
    runtimeLabel: 'Python 3',
    description: 'Letisztult Python alap automatizáláshoz, adatszkriptekhez és CLI eszközökhöz.',
    entryFile: 'main.py',
  },
  {
    id: 'node-server',
    label: 'Node.js app',
    runtimeLabel: 'Node.js',
    description: 'Node.js HTTP szerver package.json start szkripttel a 3000-es porton.',
    entryFile: 'index.js',
  },
  {
    id: 'blank',
    label: 'Üres munkaterület',
    runtimeLabel: 'Üres',
    description: 'Minimális munkaterület README.md fájllal, hogy te vagy az Ügynök nulláról építhess.',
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
  let name = 'Jelenlegi munkaterület';
  let description = 'Az aktív munkaterület-projekted.';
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
  const safeTitle = appName.trim() || 'Névtelen app';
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
<html lang="hu">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${safeTitle}</title>
    <link rel="stylesheet" href="styles.css" />
  </head>
  <body>
    <main class="shell">
      <h1>${safeTitle}</h1>
      <p>Szerkeszd az <code>index.html</code>, <code>styles.css</code> vagy <code>script.js</code> fájlt az alkalmazás építéséhez.</p>
      <button id="actionBtn" type="button">Kattintások: <span id="actionCount">0</span></button>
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

Interaktív webalkalmazás a Workspace IDE környezetben.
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
    <p>A Python szerver fut a(z) {PORT} porton.</p>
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

Python webszerver a 3000-es porton.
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

Python szkript munkaterület. Nyomd meg a Futtatás gombot a \`main.py\` indításához.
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
  res.end(\`<!doctype html><html><body style="font-family:system-ui,sans-serif;padding:2rem;"><h1>${safeTitle}</h1><p>A Node.js szerver figyel a(z) \${port} porton.</p></body></html>\`);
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

Node.js szerveralkalmazás. Nyomd meg a Futtatás gombot az \`npm start\` indításához.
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

Üres munkaterület — készen áll a fájljaidra és az Ügynök utasításaira.
`,
    },
  };
}

