/**
 * Matches the lines of a `.env` file that set `name`, with or without `export`.
 * The first group is everything before the name, to keep when replacing a value.
 * Only spaces and tabs may lead the line, so blank lines above it are kept.
 */
export function envLinePattern(name: string): RegExp {
  return new RegExp(`^([ \\t]*(?:export[ \\t]+)?)${name}[ \\t]*=.*$`, 'gm');
}
