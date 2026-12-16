import Link from 'next/link';

export default function NotFound() {
  return (
    <section className="section hero compact">
      <p className="eyebrow">404 — Not found</p>
      <h1>This page is not part of Changent</h1>
      <p className="lede">The address may have changed or never existed. Try the documentation, examples, or return to the product overview.</p>
      <div className="button-row">
        <Link className="button" href="/">
          Back to overview
        </Link>
        <Link className="button button-secondary" href="/docs">
          Read the docs
        </Link>
        <Link className="button button-secondary" href="/examples">
          Browse examples
        </Link>
      </div>
    </section>
  );
}
