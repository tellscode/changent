import Link from 'next/link';
import { getSiteConfig } from '@/lib/site';
import { CodeBlock } from '@/components/CodeBlock';

export default function HomePage() {
  const site = getSiteConfig();
  return (
    <>
      <section className="hero">
        <div className="hero-copy">
          <p className="eyebrow">Local-first · MIT open source · for OpenCode</p>
          <h1>
            Predictable OpenCode configuration for <span className="accent-text">every project</span>
          </h1>
          <p className="lede">
            Changent is a local control panel for project-scoped OpenCode custom configuration. Curate config blocks, context, skills, and
            agents once, compose them into profiles or independent per-project Current selections, and apply them atomically with
            reviewable history and rollback.
          </p>
          <div className="button-row hero-actions">
            <a className="button button-large" href={site.downloadUrl} rel="noopener noreferrer">
              Download
            </a>
            <a className="button button-secondary button-large" href={site.githubUrl} rel="noopener noreferrer">
              View on GitHub
            </a>
          </div>
          <p className="hero-note">
            Source release running locally with Docker. Not a hosted service. Applying writes files; restart or reload OpenCode to pick them
            up.
          </p>
        </div>
        <figure className="hero-visual">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src="/screenshots/current-workspace.png"
            alt="Changent project workspace showing Config, Context, Skills, and Agents sections with Active and Inactive items, profile tabs, and an apply bar."
            width={1280}
            height={860}
          />
          <figcaption>Real Changent workspace with safe demo fixtures.</figcaption>
        </figure>
      </section>

      <section className="section">
        <div className="section-heading">
          <p className="eyebrow">The problem</p>
          <h2>One shared global config does not fit projects that diverge</h2>
          <p className="lede">
            Multiple OpenCode projects need different providers, context documents, agents, and skills. Copying files by hand drifts, gets
            overwritten, and makes it hard to know what changed or roll back safely.
          </p>
        </div>
        <div className="feature-grid">
          <article className="feature-card">
            <h3>Project-scoped, not global</h3>
            <p>
              Each authorized project owns its <code>.opencode/</code> target and independent Current selection. The same profile can be
              applied to several projects without sharing live state.
            </p>
          </article>
          <article className="feature-card">
            <h3>Reusable library and profiles</h3>
            <p>
              Immutable item versions for config blocks, context documents, skills, and custom agents. Compose saved profiles as templates,
              or run a project Headless with unsaved Current changes.
            </p>
          </article>
          <article className="feature-card">
            <h3>Guarded apply and rollback</h3>
            <p>
              Full replacement of generated <code>opencode.json</code>, conflict detection that names every block, journaled staging,
              drift resolution, apply snapshots, and pinned project rollback.
            </p>
          </article>
        </div>
      </section>

      <section className="section">
        <div className="section-heading">
          <p className="eyebrow">What you control</p>
          <h2>A complete local workflow for custom configuration</h2>
        </div>
        <div className="feature-grid feature-grid-wide">
          <article className="feature-card">
            <h3>Library</h3>
            <p>
              Config blocks with one root key and any JSON value; Markdown context documents wired into generated <code>instructions</code>;
              custom agent Markdown with validated YAML frontmatter; skill bundles with safe ZIP/folder upload and file editing.
            </p>
          </article>
          <article className="feature-card">
            <h3>Profiles &amp; Current</h3>
            <p>
              Toggle items in a saved profile template without touching projects, or toggle a project&apos;s Current for immediate saved
              changes. Apply profile to project is explicit and always applies once.
            </p>
          </article>
          <article className="feature-card">
            <h3>Manual or auto-apply</h3>
            <p>
              Apply is manual by default. Per-project Auto-apply reacts only to changes affecting that project, pauses on external drift,
              and keeps project failures independent.
            </p>
          </article>
          <article className="feature-card">
            <h3>Encrypted write-only secrets</h3>
            <p>
              <code>{'{{secret:name}}'}</code> placeholders resolve server-side from a vault encrypted with the host master key. Global
              values and per-project overrides never appear in API responses, previews, diffs, or logs.
            </p>
          </article>
          <article className="feature-card">
            <h3>Pinned GitHub imports</h3>
            <p>
              Import public GitHub skill bundles or agent files pinned to a resolved commit SHA. Preview first, choose a subpath when
              ambiguous, and update explicitly — never auto-update or auto-enable.
            </p>
          </article>
          <article className="feature-card">
            <h3>History &amp; drift resolution</h3>
            <p>
              Append-only revisions, snapshot details with placeholder-only diffs, project rollback with pinned versions, item/profile
              restore, and encrypted pre-images before overwriting external edits.
            </p>
          </article>
        </div>
      </section>

      <section className="section">
        <div className="section-heading">
          <p className="eyebrow">How it works</p>
          <h2>From library to project files in four deliberate steps</h2>
        </div>
        <ol className="steps-grid">
          <li className="step-card">
            <span className="step-number">1</span>
            <h3>Authorize a project on the host</h3>
            <CodeBlock language="bash" code={'make add-project NAME=my-project PATH=/absolute/path/to/project\nmake restart\nmake authorized'} />
          </li>
          <li className="step-card">
            <span className="step-number">2</span>
            <h3>Curate reusable library items</h3>
            <p>Create or import config, context, skills, and agents. Items stay unattached until you enable them in a profile or Current.</p>
          </li>
          <li className="step-card">
            <span className="step-number">3</span>
            <h3>Compose a profile or Current</h3>
            <p>Profiles are saved templates; every project&apos;s Current is independent and may be Headless or pinned to historical versions.</p>
          </li>
          <li className="step-card">
            <span className="step-number">4</span>
            <h3>Apply, then reload OpenCode</h3>
            <p>
              Changent stages, commits, verifies, and snapshots managed files. It never runs OpenCode or reloads a running session — restart
              or reload to pick up changes.
            </p>
          </li>
        </ol>
      </section>

      <section className="section split-section">
        <div className="section-heading">
          <p className="eyebrow">Security &amp; local-first</p>
          <h2>Capability by mount, not trust by network</h2>
          <p className="lede">
            Changent runs only on loopback with explicit mounts and server-side path confinement. It cannot touch anything outside the
            mounts below.
          </p>
          <ul className="check-list">
            <li>
              <code>/data</code> read-write: database, content-addressed blobs, encrypted vault, temp uploads
            </li>
            <li>
              <code>/app/config/access.json</code> read-only runtime manifest of authorized projects
            </li>
            <li>
              <code>/run/secrets/app_master_key</code> read-only host-generated 32-byte master key
            </li>
            <li>
              each authorized project&apos;s <code>.opencode/</code> at <code>/targets/&lt;id&gt;/.opencode</code>
            </li>
          </ul>
          <p className="muted">
            No Docker socket, host home, workspace root, or generic URL proxy. Host validation, per-session CSRF, restrictive CSP, symlink
            refusal, and unmanaged-file preservation protect every request and write.
          </p>
        </div>
        <div className="security-panel">
          <h3>Secrets stay write-only</h3>
          <p>AES-256-GCM with unique nonces, unlocked from the Docker secret. No reveal endpoint, no secret values in previews or logs.</p>
          <h3>Clean recovery</h3>
          <p>Durable apply intents and journaled roll-forward recovery. Crashes never report partial success and leave no staging junk.</p>
          <h3>Unmanaged files respected</h3>
          <p>Manual commands, plugins, tools, and skills in .opencode/ are never overwritten, renamed, deleted, or chmodded.</p>
        </div>
      </section>

      <section className="section">
        <div className="section-heading">
          <p className="eyebrow">Docs &amp; examples</p>
          <h2>Read the details, copy real examples</h2>
        </div>
        <div className="feature-grid">
          <Link className="feature-card link-card" href="/docs/getting-started">
            <h3>Getting started &amp; prerequisites</h3>
            <p>Download the source release, run locally with Docker, and authorize your first project.</p>
          </Link>
          <Link className="feature-card link-card" href="/docs/profiles-current-apply">
            <h3>Profiles, Current, apply &amp; auto-apply</h3>
            <p>Headless state, pins, pending updates, and truthful OpenCode reload guidance.</p>
          </Link>
          <Link className="feature-card link-card" href="/examples">
            <h3>Copyable examples</h3>
            <p>Provider config block, context and instructions, custom agent, skill bundle, secret references, and host workflow.</p>
          </Link>
        </div>
      </section>

      <section className="section license-section">
        <div>
          <p className="eyebrow">Open source · MIT</p>
          <h2>Free and open source — use it, change it, share it</h2>
          <p className="lede">
            Changent is MIT licensed across its application code, scripts, documentation, examples, and this website. Inspect the source on
            GitHub, report issues, and contribute under the same license.
          </p>
          <div className="button-row">
            <a className="button" href={site.githubUrl} rel="noopener noreferrer">
              Star &amp; inspect on GitHub
            </a>
            <a className="button button-secondary" href={site.licenseUrl} rel="noopener noreferrer">
              Read the MIT license
            </a>
            <a className="button button-secondary" href={`${site.githubUrl}/issues`} rel="noopener noreferrer">
              Report an issue
            </a>
          </div>
        </div>
      </section>

      <section className="section cta-section">
        <h2>Take control of OpenCode configuration across every project</h2>
        <p className="lede">Download the source release, run it locally with Docker, and keep each project&apos;s configuration reviewable.</p>
        <div className="button-row">
          <a className="button button-large" href={site.downloadUrl} rel="noopener noreferrer">
            Download latest release
          </a>
          <a className="button button-secondary button-large" href={site.githubUrl} rel="noopener noreferrer">
            View source on GitHub
          </a>
        </div>
      </section>
    </>
  );
}
