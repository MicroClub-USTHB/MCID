export type ClientKind = 'web' | 'spa' | 'native' | 'service';

export function validateRedirectUri(uri: string, kind: ClientKind): void {
  if (!uri || uri !== uri.trim()) {
    throw new Error(
      'Redirect URI must not be empty or have surrounding whitespace',
    );
  }
  if (uri.includes('#'))
    throw new Error('Redirect URI fragments are not allowed');
  if (uri.includes('*'))
    throw new Error('Redirect URI wildcards are not allowed');

  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    throw new Error('Redirect URI must be an absolute URI');
  }

  if (parsed.username || parsed.password) {
    throw new Error('Redirect URI user information is not allowed');
  }

  if (parsed.protocol === 'https:') {
    if (!parsed.hostname)
      throw new Error('Redirect URI must include a hostname');
    return;
  }

  if (kind !== 'native') {
    throw new Error(
      'Only native clients may use HTTP loopback or private-use URIs',
    );
  }

  if (parsed.protocol === 'http:') {
    if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
      throw new Error('Native HTTP redirect URIs must use a loopback host');
    }
    return;
  }

  const scheme = uri.slice(0, uri.indexOf(':'));
  if (
    !/^[A-Za-z][A-Za-z0-9+.-]*$/.test(scheme) ||
    !scheme.includes('.') ||
    uri.slice(scheme.length + 1).startsWith('//') ||
    parsed.protocol === 'file:'
  ) {
    throw new Error(
      'Native private-use redirect URI must use a reverse-domain scheme',
    );
  }
}
