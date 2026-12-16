import { useSyncExternalStore, type ReactNode } from 'react';

export type Route =
  | { name: 'home' }
  | { name: 'projects' }
  | { name: 'project-current'; projectId: string }
  | { name: 'project-profile'; projectId: string; profileId: string }
  | { name: 'project-history'; projectId: string }
  | { name: 'library' }
  | { name: 'secrets' }
  | { name: 'access' };

export function parseRoute(pathname: string): Route {
  const parts = pathname.replace(/\/+$/, '').split('/').filter(Boolean);
  if (parts.length === 0) return { name: 'home' };
  if (parts[0] === 'library') return { name: 'library' };
  if (parts[0] === 'secrets') return { name: 'secrets' };
  if (parts[0] === 'access') return { name: 'access' };
  if (parts[0] === 'projects') {
    if (parts.length === 1) return { name: 'projects' };
    const projectId = decodeURIComponent(parts[1]!);
    if (parts[2] === 'profile' && parts[3]) {
      return { name: 'project-profile', projectId, profileId: decodeURIComponent(parts[3]) };
    }
    if (parts[2] === 'history') return { name: 'project-history', projectId };
    return { name: 'project-current', projectId };
  }
  return { name: 'home' };
}

const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function navigate(path: string, replace = false): void {
  if (replace) window.history.replaceState({}, '', path);
  else window.history.pushState({}, '', path);
  emit();
}

export function routeHref(route: Route): string {
  switch (route.name) {
    case 'home':
      return '/';
    case 'projects':
      return '/projects';
    case 'library':
      return '/library';
    case 'secrets':
      return '/secrets';
    case 'access':
      return '/access';
    case 'project-current':
      return `/projects/${encodeURIComponent(route.projectId)}/current`;
    case 'project-profile':
      return `/projects/${encodeURIComponent(route.projectId)}/profile/${encodeURIComponent(route.profileId)}`;
    case 'project-history':
      return `/projects/${encodeURIComponent(route.projectId)}/history`;
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const onPop = () => listener();
  window.addEventListener('popstate', onPop);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('popstate', onPop);
  };
}

function getSnapshot(): string {
  return window.location.pathname;
}

export function useRoute(): Route {
  const pathname = useSyncExternalStore(subscribe, getSnapshot, () => '/');
  return parseRoute(pathname);
}

export function Link(props: { to: string; children: ReactNode; className?: string; onClick?: () => void; 'aria-current'?: 'page' | undefined; title?: string }) {
  return (
    <a
      href={props.to}
      className={props.className}
      aria-current={props['aria-current']}
      title={props.title}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
        event.preventDefault();
        props.onClick?.();
        navigate(props.to);
      }}
    >
      {props.children}
    </a>
  );
}
