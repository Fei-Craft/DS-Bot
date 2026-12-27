// Tech stack detection from a repository's HEAD tree and manifests. Adapted from repo-xray (MIT, see NOTICE).

const IGNORE_DIR = /(^|\/)(node_modules|vendor|third_party|3rdparty|dist|build|out|target|\.next|\.nuxt|coverage|__pycache__|Pods|\.yarn|bower_components|\.venv|venv)\//;

const LANG = Object.freeze(Object.assign(Object.create(null), {
  ts: 'TypeScript', tsx: 'TypeScript', mts: 'TypeScript', cts: 'TypeScript',
  js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript',
  py: 'Python', pyi: 'Python', ipynb: 'Jupyter Notebook',
  go: 'Go', rs: 'Rust', java: 'Java', kt: 'Kotlin', kts: 'Kotlin', scala: 'Scala', groovy: 'Groovy',
  swift: 'Swift', m: 'Objective-C', mm: 'Objective-C',
  c: 'C', h: 'C/C++ Header', cc: 'C++', cpp: 'C++', cxx: 'C++', hpp: 'C++', hh: 'C++',
  cs: 'C#', fs: 'F#', vb: 'Visual Basic',
  rb: 'Ruby', php: 'PHP', pl: 'Perl', lua: 'Lua', r: 'R', jl: 'Julia', dart: 'Dart', ex: 'Elixir', exs: 'Elixir', erl: 'Erlang', clj: 'Clojure', hs: 'Haskell', ml: 'OCaml', zig: 'Zig', nim: 'Nim', sol: 'Solidity',
  vue: 'Vue', svelte: 'Svelte', astro: 'Astro',
  html: 'HTML', htm: 'HTML', css: 'CSS', scss: 'SCSS', sass: 'SCSS', less: 'Less', styl: 'Stylus',
  sh: 'Shell', bash: 'Shell', zsh: 'Shell', fish: 'Shell', ps1: 'PowerShell', bat: 'Batch',
  sql: 'SQL', proto: 'Protocol Buffers', thrift: 'Thrift', graphql: 'GraphQL', gql: 'GraphQL',
  tf: 'HCL', hcl: 'HCL', nix: 'Nix', dockerfile: 'Dockerfile', cmake: 'CMake', gradle: 'Gradle',
  md: 'Markdown', mdx: 'MDX', rst: 'reStructuredText',
  json: 'JSON', yaml: 'YAML', yml: 'YAML', toml: 'TOML', xml: 'XML',
}));
const PM_NAMES = Object.freeze(Object.assign(Object.create(null), { pnpm: 'pnpm', yarn: 'Yarn', npm: 'npm', bun: 'Bun' }));
const DATA_LANGS = new Set(['Markdown', 'MDX', 'reStructuredText', 'JSON', 'YAML', 'TOML', 'XML']);

/** [regex on path, name, category] */
const MARKERS = [
  [/(^|\/)Dockerfile[^/]*$|\.dockerfile$/i, 'Docker', 'Build & deploy'],
  [/(^|\/)(docker-)?compose[^/]*\.ya?ml$/i, 'Docker Compose', 'Build & deploy'],
  [/(^|\/)\.gitlab-ci\.ya?ml$/, 'GitLab CI', 'CI/CD'],
  [/^\.github\/workflows\/[^/]+\.ya?ml$/, 'GitHub Actions', 'CI/CD'],
  [/(^|\/)Jenkinsfile$/, 'Jenkins', 'CI/CD'],
  [/(^|\/)\.circleci\/config\.yml$/, 'CircleCI', 'CI/CD'],
  [/(^|\/)azure-pipelines\.ya?ml$/, 'Azure Pipelines', 'CI/CD'],
  [/(^|\/)Chart\.yaml$/, 'Helm', 'Build & deploy'],
  [/(^|\/)(kustomization\.ya?ml)$/, 'Kustomize', 'Build & deploy'],
  [/\.tf$/, 'Terraform', 'Build & deploy'],
  [/(^|\/)(Makefile|GNUmakefile)$/, 'Make', 'Build & deploy'],
  [/(^|\/)CMakeLists\.txt$/, 'CMake', 'Build & deploy'],
  [/(^|\/)BUILD(\.bazel)?$|(^|\/)WORKSPACE(\.bazel)?$|(^|\/)MODULE\.bazel$/, 'Bazel', 'Build & deploy'],
  [/(^|\/)pnpm-workspace\.yaml$/, 'pnpm workspace', 'Monorepo'],
  [/(^|\/)turbo\.json$/, 'Turborepo', 'Monorepo'],
  [/(^|\/)nx\.json$/, 'Nx', 'Monorepo'],
  [/(^|\/)lerna\.json$/, 'Lerna', 'Monorepo'],
  [/(^|\/)(\.eslintrc[^/]*|eslint\.config\.[cm]?[jt]s)$/, 'ESLint', 'Code quality'],
  [/(^|\/)biome\.jsonc?$/, 'Biome', 'Code quality'],
  [/(^|\/)\.prettierrc[^/]*$|(^|\/)prettier\.config\.[cm]?js$/, 'Prettier', 'Code quality'],
  [/(^|\/)\.golangci\.ya?ml$/, 'golangci-lint', 'Code quality'],
  [/(^|\/)(ruff\.toml|\.ruff\.toml)$/, 'Ruff', 'Code quality'],
  [/(^|\/)\.pre-commit-config\.yaml$/, 'pre-commit', 'Code quality'],
  [/(^|\/)\.husky\//, 'Husky', 'Code quality'],
  [/(^|\/)sonar-project\.properties$/, 'SonarQube', 'Code quality'],
  [/(^|\/)tsconfig[^/]*\.json$/, 'TypeScript', 'Language & runtime'],
  [/(^|\/)\.nvmrc$|(^|\/)\.node-version$/, 'Node.js', 'Language & runtime'],
  [/(^|\/)\.python-version$/, 'Python', 'Language & runtime'],
  [/(^|\/)\.tool-versions$|(^|\/)mise\.toml$|(^|\/)\.mise\.toml$/, 'mise / asdf', 'Language & runtime'],
  [/(^|\/)vite\.config\.[cm]?[jt]s$/, 'Vite', 'Build tools'],
  [/(^|\/)webpack\.config\.[cm]?[jt]s$/, 'webpack', 'Build tools'],
  [/(^|\/)rollup\.config\.[cm]?[jt]s$/, 'Rollup', 'Build tools'],
  [/(^|\/)electron-builder\.(ya?ml|json|[cm]?js)$|(^|\/)forge\.config\.[cm]?[jt]s$/, 'Electron packaging', 'Build tools'],
  [/(^|\/)vitest\.(config|workspace)\.[cm]?[jt]s$/, 'Vitest', 'Testing'],
  [/(^|\/)jest\.config\.[cm]?[jt]s$/, 'Jest', 'Testing'],
  [/(^|\/)playwright\.config\.[cm]?[jt]s$/, 'Playwright', 'Testing'],
  [/(^|\/)cypress\.config\.[cm]?[jt]s$/, 'Cypress', 'Testing'],
  [/(^|\/)(pytest\.ini|conftest\.py)$/, 'pytest', 'Testing'],
  [/(^|\/)tailwind\.config\.[cm]?[jt]s$/, 'Tailwind CSS', 'Frontend'],
  [/(^|\/)next\.config\.[cm]?[jt]s$/, 'Next.js', 'Frontend'],
  [/(^|\/)nuxt\.config\.[cm]?[jt]s$/, 'Nuxt', 'Frontend'],
  [/(^|\/)svelte\.config\.[cm]?js$/, 'SvelteKit', 'Frontend'],
  [/(^|\/)angular\.json$/, 'Angular', 'Frontend'],
  [/(^|\/)schema\.prisma$/, 'Prisma', 'Data'],
  [/(^|\/)alembic\.ini$/, 'Alembic', 'Data'],
  [/(^|\/)openapi[^/]*\.(ya?ml|json)$|(^|\/)swagger[^/]*\.(ya?ml|json)$/i, 'OpenAPI', 'API definitions'],
  [/\.proto$/, 'Protocol Buffers', 'API definitions'],
  [/\.thrift$/, 'Thrift', 'API definitions'],
  [/(^|\/)buf\.(gen\.)?yaml$/, 'Buf', 'API definitions'],
  [/\.graphqls?$/, 'GraphQL', 'API definitions'],
  [/(^|\/)Podfile$/, 'CocoaPods', 'Mobile'],
  [/(^|\/)Package\.swift$/, 'Swift Package Manager', 'Mobile'],
  [/\.xcodeproj\//, 'Xcode', 'Mobile'],
  [/(^|\/)AndroidManifest\.xml$/, 'Android', 'Mobile'],
  [/(^|\/)pubspec\.yaml$/, 'Flutter / Dart', 'Mobile'],
  [/(^|\/)(AGENTS|CLAUDE)\.md$/, 'AI agent instructions (AGENTS.md / CLAUDE.md)', 'Engineering practice'],
  [/(^|\/)\.cursor(rules|\/rules\/)/, 'Cursor rules', 'Engineering practice'],
  [/(^|\/)CODEOWNERS$/, 'CODEOWNERS', 'Engineering practice'],
  [/(^|\/)\.changeset\//, 'Changesets', 'Engineering practice'],
];

const LOCKFILES = [
  [/(^|\/)pnpm-lock\.yaml$/, 'pnpm'],
  [/(^|\/)yarn\.lock$/, 'Yarn'],
  [/(^|\/)package-lock\.json$/, 'npm'],
  [/(^|\/)bun\.lockb?$/, 'Bun'],
  [/(^|\/)uv\.lock$/, 'uv'],
  [/(^|\/)poetry\.lock$/, 'Poetry'],
  [/(^|\/)Pipfile\.lock$/, 'Pipenv'],
  [/(^|\/)Cargo\.lock$/, 'Cargo'],
  [/(^|\/)go\.sum$/, 'Go modules'],
  [/(^|\/)Gemfile\.lock$/, 'Bundler'],
  [/(^|\/)composer\.lock$/, 'Composer'],
  [/(^|\/)gradle\.lockfile$|(^|\/)gradlew$/, 'Gradle'],
  [/(^|\/)mvnw$/, 'Maven'],
];

/** Known dependency → [display name, category]. Keys are exact names or prefixes ending with '*'. */
const DEPS = Object.freeze(Object.assign(Object.create(null), {
  react: ['React', 'Frontend'], 'react-dom': ['React', 'Frontend'], vue: ['Vue', 'Frontend'], svelte: ['Svelte', 'Frontend'], 'solid-js': ['Solid', 'Frontend'], preact: ['Preact', 'Frontend'], '@angular/core': ['Angular', 'Frontend'],
  next: ['Next.js', 'Frontend'], nuxt: ['Nuxt', 'Frontend'], '@remix-run/react': ['Remix', 'Frontend'], astro: ['Astro', 'Frontend'], gatsby: ['Gatsby', 'Frontend'],
  'react-native': ['React Native', 'Mobile'], expo: ['Expo', 'Mobile'],
  electron: ['Electron', 'Desktop'], '@tauri-apps/api': ['Tauri', 'Desktop'],
  tailwindcss: ['Tailwind CSS', 'Frontend'], 'styled-components': ['styled-components', 'Frontend'], '@emotion/react': ['Emotion', 'Frontend'], sass: ['Sass', 'Frontend'], 'antd': ['Ant Design', 'Frontend'], '@mui/material': ['MUI', 'Frontend'], '@radix-ui/*': ['Radix UI', 'Frontend'], 'lucide-react': ['Lucide', 'Frontend'], 'framer-motion': ['Framer Motion', 'Frontend'],
  redux: ['Redux', 'Frontend'], '@reduxjs/toolkit': ['Redux Toolkit', 'Frontend'], zustand: ['Zustand', 'Frontend'], jotai: ['Jotai', 'Frontend'], mobx: ['MobX', 'Frontend'], pinia: ['Pinia', 'Frontend'], '@tanstack/react-query': ['TanStack Query', 'Frontend'], swr: ['SWR', 'Frontend'], 'react-router': ['React Router', 'Frontend'], 'react-router-dom': ['React Router', 'Frontend'], '@tanstack/react-router': ['TanStack Router', 'Frontend'],
  echarts: ['ECharts', 'Frontend'], 'chart.js': ['Chart.js', 'Frontend'], d3: ['D3', 'Frontend'], three: ['three.js', 'Frontend'], '@xyflow/react': ['React Flow', 'Frontend'], 'monaco-editor': ['Monaco Editor', 'Frontend'], '@codemirror/*': ['CodeMirror', 'Frontend'], 'xterm': ['xterm.js', 'Frontend'], '@xterm/xterm': ['xterm.js', 'Frontend'],
  express: ['Express', 'Backend'], fastify: ['Fastify', 'Backend'], koa: ['Koa', 'Backend'], hono: ['Hono', 'Backend'], '@nestjs/core': ['NestJS', 'Backend'], 'socket.io': ['Socket.IO', 'Backend'], ws: ['ws (WebSocket)', 'Backend'], '@trpc/server': ['tRPC', 'Backend'], 'graphql': ['GraphQL', 'Backend'], '@grpc/grpc-js': ['gRPC', 'Backend'], 'undici': ['undici', 'Backend'],
  prisma: ['Prisma', 'Data'], '@prisma/client': ['Prisma', 'Data'], 'drizzle-orm': ['Drizzle', 'Data'], typeorm: ['TypeORM', 'Data'], sequelize: ['Sequelize', 'Data'], mongoose: ['Mongoose', 'Data'], 'better-sqlite3': ['SQLite', 'Data'], sqlite3: ['SQLite', 'Data'], ioredis: ['Redis', 'Data'], redis: ['Redis', 'Data'], pg: ['PostgreSQL', 'Data'], mysql2: ['MySQL', 'Data'], kysely: ['Kysely', 'Data'], dexie: ['IndexedDB (Dexie)', 'Data'],
  zod: ['Zod', 'Libraries'], 'class-validator': ['class-validator', 'Libraries'], lodash: ['Lodash', 'Libraries'], 'date-fns': ['date-fns', 'Libraries'], dayjs: ['Day.js', 'Libraries'], immer: ['Immer', 'Libraries'], rxjs: ['RxJS', 'Libraries'], effect: ['Effect', 'Libraries'], 'yaml': ['YAML', 'Libraries'], 'commander': ['Commander', 'Libraries'], 'yargs': ['yargs', 'Libraries'], 'ink': ['Ink (CLI UI)', 'Libraries'],
  openai: ['OpenAI SDK', 'AI'], '@anthropic-ai/sdk': ['Anthropic SDK', 'AI'], '@anthropic-ai/claude-agent-sdk': ['Claude Agent SDK', 'AI'], langchain: ['LangChain', 'AI'], '@langchain/*': ['LangChain', 'AI'], ai: ['Vercel AI SDK', 'AI'], '@ai-sdk/*': ['Vercel AI SDK', 'AI'], '@modelcontextprotocol/sdk': ['MCP SDK', 'AI'], '@google/genai': ['Google GenAI SDK', 'AI'], 'tiktoken': ['tiktoken', 'AI'], '@mariozechner/pi-ai': ['pi-ai', 'AI'],
  typescript: ['TypeScript', 'Language & runtime'], vite: ['Vite', 'Build tools'], webpack: ['webpack', 'Build tools'], esbuild: ['esbuild', 'Build tools'], rollup: ['Rollup', 'Build tools'], tsup: ['tsup', 'Build tools'], turbo: ['Turborepo', 'Monorepo'], '@swc/core': ['SWC', 'Build tools'], 'electron-builder': ['electron-builder', 'Build tools'], '@electron-forge/cli': ['Electron Forge', 'Build tools'], 'electron-vite': ['electron-vite', 'Build tools'], rspack: ['Rspack', 'Build tools'], '@rspack/core': ['Rspack', 'Build tools'], tsx: ['tsx', 'Build tools'],
  vitest: ['Vitest', 'Testing'], jest: ['Jest', 'Testing'], mocha: ['Mocha', 'Testing'], '@playwright/test': ['Playwright', 'Testing'], playwright: ['Playwright', 'Testing'], cypress: ['Cypress', 'Testing'], '@testing-library/react': ['Testing Library', 'Testing'], msw: ['MSW', 'Testing'], storybook: ['Storybook', 'Testing'],
  eslint: ['ESLint', 'Code quality'], prettier: ['Prettier', 'Code quality'], '@biomejs/biome': ['Biome', 'Code quality'], husky: ['Husky', 'Code quality'], 'lint-staged': ['lint-staged', 'Code quality'], knip: ['Knip', 'Code quality'],
  '@sentry/*': ['Sentry', 'Observability'], '@opentelemetry/*': ['OpenTelemetry', 'Observability'], pino: ['pino', 'Observability'], winston: ['winston', 'Observability'], 'electron-log': ['electron-log', 'Observability'],
  // Python
  django: ['Django', 'Backend'], flask: ['Flask', 'Backend'], fastapi: ['FastAPI', 'Backend'], starlette: ['Starlette', 'Backend'], tornado: ['Tornado', 'Backend'], uvicorn: ['Uvicorn', 'Backend'], gunicorn: ['Gunicorn', 'Backend'], celery: ['Celery', 'Backend'], aiohttp: ['aiohttp', 'Backend'], grpcio: ['gRPC', 'Backend'], pydantic: ['Pydantic', 'Libraries'],
  sqlalchemy: ['SQLAlchemy', 'Data'], alembic: ['Alembic', 'Data'], 'psycopg2': ['PostgreSQL', 'Data'], 'psycopg2-binary': ['PostgreSQL', 'Data'], pymongo: ['MongoDB', 'Data'], pandas: ['pandas', 'Data'], numpy: ['NumPy', 'Data'], polars: ['Polars', 'Data'],
  torch: ['PyTorch', 'AI'], tensorflow: ['TensorFlow', 'AI'], jax: ['JAX', 'AI'], transformers: ['Transformers', 'AI'], vllm: ['vLLM', 'AI'], 'scikit-learn': ['scikit-learn', 'AI'], 'llama-index': ['LlamaIndex', 'AI'], anthropic: ['Anthropic SDK', 'AI'], 'langgraph': ['LangGraph', 'AI'],
  pytest: ['pytest', 'Testing'], ruff: ['Ruff', 'Code quality'], mypy: ['mypy', 'Code quality'], black: ['Black', 'Code quality'],
  // Go
  'github.com/gin-gonic/gin': ['Gin', 'Backend'], 'github.com/labstack/echo/v4': ['Echo', 'Backend'], 'github.com/gofiber/fiber/v2': ['Fiber', 'Backend'], 'github.com/cloudwego/hertz': ['Hertz', 'Backend'], 'github.com/cloudwego/kitex': ['Kitex', 'Backend'], 'google.golang.org/grpc': ['gRPC', 'Backend'], 'github.com/go-kratos/kratos/v2': ['Kratos', 'Backend'], 'github.com/zeromicro/go-zero': ['go-zero', 'Backend'],
  'gorm.io/gorm': ['GORM', 'Data'], 'github.com/redis/go-redis/v9': ['Redis', 'Data'], 'github.com/go-redis/redis/v8': ['Redis', 'Data'], 'go.mongodb.org/mongo-driver': ['MongoDB', 'Data'], 'github.com/jmoiron/sqlx': ['sqlx', 'Data'], 'entgo.io/ent': ['ent', 'Data'],
  'github.com/spf13/cobra': ['Cobra', 'Libraries'], 'github.com/spf13/viper': ['Viper', 'Libraries'], 'go.uber.org/zap': ['zap', 'Observability'], 'github.com/sirupsen/logrus': ['logrus', 'Observability'], 'go.opentelemetry.io/otel': ['OpenTelemetry', 'Observability'], 'github.com/prometheus/client_golang': ['Prometheus', 'Observability'], 'github.com/stretchr/testify': ['testify', 'Testing'],
  // Rust
  tokio: ['Tokio', 'Backend'], axum: ['Axum', 'Backend'], 'actix-web': ['Actix Web', 'Backend'], serde: ['Serde', 'Libraries'], clap: ['clap', 'Libraries'], tauri: ['Tauri', 'Desktop'], sqlx: ['SQLx', 'Data'], diesel: ['Diesel', 'Data'], tracing: ['tracing', 'Observability'], reqwest: ['reqwest', 'Backend'],
  // JVM
  'spring-boot-starter*': ['Spring Boot', 'Backend'], 'spring-boot-starter-web': ['Spring Boot', 'Backend'], 'mybatis*': ['MyBatis', 'Data'], 'junit*': ['JUnit', 'Testing'], 'lombok': ['Lombok', 'Libraries'], 'ktor*': ['Ktor', 'Backend'],
  // Ruby / PHP
  rails: ['Ruby on Rails', 'Backend'], sinatra: ['Sinatra', 'Backend'], rspec: ['RSpec', 'Testing'], 'laravel/framework': ['Laravel', 'Backend'], 'symfony/*': ['Symfony', 'Backend'],
  // Flutter
  flutter: ['Flutter', 'Mobile'], provider: ['provider', 'Frontend'], riverpod: ['Riverpod', 'Frontend'],
}));
const DEP_PREFIX = Object.entries(DEPS)
  .filter(([k]) => k.endsWith('*'))
  .map(([k, v]) => [k.slice(0, -1), v]);
function knownDep(name) {
  if (Object.hasOwn(DEPS, name) && !name.endsWith('*')) return DEPS[name];
  for (const [p, v] of DEP_PREFIX) if (name.startsWith(p)) return v;
  return null;
}

const MANIFEST_RE = /(^|\/)(package\.json|go\.mod|Cargo\.toml|pyproject\.toml|requirements[^/]*\.txt|Pipfile|setup\.cfg|pom\.xml|build\.gradle(\.kts)?|Gemfile|composer\.json|pubspec\.yaml)$/;
const MANIFEST_CAP = Object.freeze(Object.assign(Object.create(null), { 'package.json': 60, default: 15 }));

/** Pick manifest blobs to read (shallow first, bounded). */
export function pickManifests(tree) {
  const byName = new Map();
  for (const t of tree) {
    if (IGNORE_DIR.test(t.path) || !MANIFEST_RE.test(t.path) || /(^|\/)(test|tests|fixtures?|examples?|__tests__|testdata|e2e)\//.test(t.path)) continue;
    const name = t.path.split('/').pop();
    const key = /^requirements/.test(name) ? 'requirements' : name;
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(t);
  }
  const picked = [];
  for (const [key, list] of byName) {
    list.sort((a, b) => a.path.split('/').length - b.path.split('/').length || a.path.localeCompare(b.path));
    picked.push(...list.slice(0, MANIFEST_CAP[key] ?? MANIFEST_CAP.default));
  }
  return picked;
}

function depsFrom(path, text) {
  const name = path.split('/').pop();
  const out = [];
  try {
    if (name === 'package.json') {
      const j = JSON.parse(text);
      for (const k of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) if (j[k] && typeof j[k] === 'object') out.push(...Object.keys(j[k]));
      return { deps: out, meta: { name: j.name, workspaces: Boolean(j.workspaces), engines: j.engines?.node || null, pm: typeof j.packageManager === 'string' ? j.packageManager.split('@')[0] : null } };
    }
    if (name === 'go.mod') {
      let inReq = false;
      let goVer = null;
      for (const raw of text.split('\n')) {
        const l = raw.trim();
        if (l.startsWith('go ')) goVer = l.slice(3).trim();
        if (l.startsWith('require (')) {
          inReq = true;
          continue;
        }
        if (inReq && l === ')') inReq = false;
        const m = inReq ? l.match(/^(\S+)\s+v/) : l.match(/^require\s+(\S+)\s+v/);
        if (m && !l.includes('// indirect')) out.push(m[1]);
      }
      return { deps: out, meta: { go: goVer } };
    }
    if (name === 'Cargo.toml') {
      let sec = '';
      for (const raw of text.split('\n')) {
        const l = raw.trim();
        const s = l.match(/^\[([^\]]+)\]/);
        if (s) {
          sec = s[1];
          continue;
        }
        if (/dependencies$/.test(sec)) {
          const m = l.match(/^([A-Za-z0-9_-]+)\s*=/);
          if (m) out.push(m[1]);
        }
      }
      return { deps: out, meta: {} };
    }
    if (name === 'setup.cfg') {
      let options = false;
      let indent = -1;
      const add = (requirement, { multiline = false } = {}) => {
        const trimmed = requirement.trim();
        if (trimmed === '' || /^file\s*:/i.test(trimmed)) return;
        // In multiline setup.cfg lists, each indented line is one PEP 508 requirement
        // so any semicolon begins an environment marker; in single-line lists, semicolons
        // separate requirements unless followed by a PEP 508 marker expression.
        const parts = multiline ? [trimmed.split(';')[0]] : trimmed.split(';');
        for (const part of parts) {
          if (!multiline && /^\s*\(*\s*(python_version|python_full_version|os_name|sys_platform|platform_\w+|implementation_\w+|extra)\s*(?:[<>=!~]|(?:not\s+)?in\b)/i.test(part)) break;
          const pkg = part.trim().match(/^([A-Za-z0-9_.-]+)/)?.[1];
          if (pkg) out.push(pkg.toLowerCase());
        }
      };
      for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (line === '' || /^[#;]/.test(line)) continue;
        const section = line.match(/^\[([^\]]+)\]/);
        if (section) {
          options = section[1] === 'options';
          indent = -1;
        } else if (options) {
          const lineIndent = raw.search(/\S/);
          if (indent >= 0 && lineIndent > indent) {
            add(line, { multiline: true });
            continue;
          }
          const option = line.match(/^install_requires\s*[:=]\s*(.*)$/i);
          indent = option ? lineIndent : -1;
          if (option) add(option[1], { multiline: false });
        }
      }
      return { deps: out, meta: {} };
    }
    if (name === 'pyproject.toml' || name === 'Pipfile') {
      const lines = text.split('\n');
      let sec = '';
      let inArr = false;
      for (const raw of lines) {
        const l = raw.trim();
        const s = l.match(/^\[([^\]]+)\]/);
        if (s) {
          sec = s[1];
          inArr = false;
          continue;
        }
        if (/^(dependencies|requires|install_requires)\s*=\s*\[/.test(l) || /^[a-z-]+\s*=\s*\[/.test(l) && /optional-dependencies|dependency-groups/.test(sec)) inArr = true;
        if (inArr) {
          for (const token of l.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|\]|#.*/g)) {
            if (token[0] === ']') {
              inArr = false;
              break;
            }
            if (token[0].startsWith('#')) break;
            const pkg = (token[1] ?? token[2]).match(/^([A-Za-z0-9_.-]+)/)?.[1];
            if (pkg) out.push(pkg.toLowerCase());
          }
          continue;
        }
        if (/(poetry\.(dev-)?dependencies|^packages$|^dev-packages$|poetry\.group\.[^.]+\.dependencies)/.test(sec)) {
          const m = l.match(/^([A-Za-z0-9_.-]+)\s*=/);
          if (m && m[1] !== 'python') out.push(m[1].toLowerCase());
        }
      }
      return { deps: out, meta: {} };
    }
    if (/^requirements/.test(name)) {
      for (const raw of text.split('\n')) {
        const m = raw.trim().match(/^([A-Za-z0-9_.-]+)/);
        if (m && !raw.trim().startsWith('-')) out.push(m[1].toLowerCase());
      }
      return { deps: out, meta: {} };
    }
    if (name === 'pom.xml') {
      for (const m of text.matchAll(/<artifactId>([^<]+)<\/artifactId>/g)) out.push(m[1]);
      return { deps: out, meta: {} };
    }
    if (/^build\.gradle/.test(name)) {
      for (const m of text.matchAll(/(?:implementation|api|compileOnly|testImplementation|kapt|ksp)\s*\(?\s*["']([^:"']+):([^:"']+)/g)) out.push(m[2]);
      return { deps: out, meta: {} };
    }
    if (name === 'Gemfile') {
      for (const m of text.matchAll(/^\s*gem\s+["']([^"']+)/gm)) out.push(m[1]);
      return { deps: out, meta: {} };
    }
    if (name === 'composer.json') {
      const j = JSON.parse(text);
      for (const k of ['require', 'require-dev']) if (j[k]) out.push(...Object.keys(j[k]));
      return { deps: out, meta: {} };
    }
    if (name === 'pubspec.yaml') {
      let inDeps = false;
      for (const raw of text.split('\n')) {
        if (/^(dev_)?dependencies:/.test(raw)) {
          inDeps = true;
          continue;
        }
        if (/^\S/.test(raw)) inDeps = false;
        const m = inDeps && raw.match(/^ {2}([a-z0-9_]+):/);
        if (m) out.push(m[1]);
      }
      return { deps: out, meta: {} };
    }
  } catch {
    return { deps: [], meta: { parseError: true } };
  }
  return { deps: out, meta: {} };
}

/**
 * @param {{ path: string, oid: string }[]} tree
 * @param {Map<string, string>} blobs oid -> text
 * @param {{ path: string, oid: string }[]} manifests
 */
export function buildTechStack(tree, blobs, manifests) {
  const lang = new Map();
  let codeFiles = 0;
  for (const t of tree) {
    if (IGNORE_DIR.test(t.path)) continue;
    const base = t.path.split('/').pop() || '';
    const ext = /^Dockerfile/i.test(base) ? 'dockerfile' : base.includes('.') ? base.split('.').pop().toLowerCase() : '';
    const l = Object.hasOwn(LANG, ext) ? LANG[ext] : undefined;
    if (!l) continue;
    if (/\.min\.(js|css)$/.test(base) || /(^|\/)(package-lock|pnpm-lock)\./.test(t.path)) continue;
    lang.set(l, (lang.get(l) || 0) + 1);
    if (!DATA_LANGS.has(l)) codeFiles++;
  }
  const languages = [...lang.entries()].filter(([l]) => !DATA_LANGS.has(l)).sort((a, b) => b[1] - a[1]).map(([name, files]) => ({ name, files, share: codeFiles ? files / codeFiles : 0 }));
  const docs = [...lang.entries()].filter(([l]) => DATA_LANGS.has(l)).sort((a, b) => b[1] - a[1]).map(([name, files]) => ({ name, files }));

  /** name -> { category, evidence:Set, count } */
  const items = new Map();
  const add = (name, category, evidence, weight = 1) => {
    let it = items.get(name);
    if (!it) items.set(name, (it = { name, category, evidence: [], count: 0 }));
    it.count += weight;
    if (it.evidence.length < 3 && !it.evidence.includes(evidence)) it.evidence.push(evidence);
  };
  for (const t of tree) {
    if (IGNORE_DIR.test(t.path)) continue;
    for (const [re, name, cat] of MARKERS) if (re.test(t.path)) add(name, cat, t.path);
  }
  const pms = new Map();
  for (const t of tree) {
    if (IGNORE_DIR.test(t.path)) continue;
    for (const [re, name] of LOCKFILES) if (re.test(t.path)) pms.set(name, (pms.get(name) || 0) + 1);
  }

  const depCount = new Map();
  const unknown = new Map();
  let pkgCount = 0;
  let workspaces = false;
  const engines = new Set();
  let goVersion = null;
  const manifestStats = new Map();
  for (const m of manifests) {
    const text = blobs.get(m.oid);
    const file = m.path.split('/').pop();
    manifestStats.set(file, (manifestStats.get(file) || 0) + 1);
    if (text == null) continue;
    const { deps, meta } = depsFrom(m.path, text);
    if (file === 'package.json') {
      pkgCount++;
      if (meta.workspaces) workspaces = true;
      if (meta.engines) engines.add(`Node ${meta.engines}`);
      if (meta.pm) {
        // The display name the lock files use, so a packageManager field adds to that count.
        const pmName = Object.hasOwn(PM_NAMES, meta.pm) ? PM_NAMES[meta.pm] : meta.pm;
        pms.set(pmName, (pms.get(pmName) || 0) + 1);
      }
    }
    if (meta.go) goVersion = meta.go;
    for (const d of new Set(deps)) {
      const k = knownDep(d);
      if (k) add(k[0], k[1], `${m.path} → ${d}`);
      else if (!d.startsWith('@types/')) unknown.set(d, (unknown.get(d) || 0) + 1);
      depCount.set(d, (depCount.get(d) || 0) + 1);
    }
  }
  if (workspaces || pkgCount > 3) add('npm workspaces / monorepo', 'Monorepo', `${pkgCount} package.json files`);
  if (goVersion) add(`Go ${goVersion}`, 'Language & runtime', 'go.mod');
  for (const e of engines) add(e, 'Language & runtime', 'package.json engines');

  const ORDER = ['Language & runtime', 'Frontend', 'Desktop', 'Mobile', 'Backend', 'AI', 'Data', 'API definitions', 'Libraries', 'Build tools', 'Monorepo', 'Testing', 'Code quality', 'Observability', 'CI/CD', 'Build & deploy', 'Engineering practice'];
  const groups = ORDER.map((cat) => ({
    category: cat,
    items: [...items.values()].filter((i) => i.category === cat).sort((a, b) => b.count - a.count),
  })).filter((g) => g.items.length);
  return {
    languages,
    docs,
    groups,
    packageManagers: [...pms.entries()].sort((a, b) => b[1] - a[1]).map(([name, n]) => ({ name, n })),
    manifests: [...manifestStats.entries()].map(([name, n]) => ({ name, n })),
    packages: pkgCount,
    otherDeps: [...unknown.entries()].sort((a, b) => b[1] - a[1]).slice(0, 16).map(([name, n]) => ({ name, n })),
    files: tree.length,
  };
}
