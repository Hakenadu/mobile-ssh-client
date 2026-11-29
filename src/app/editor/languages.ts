import { LanguageDescription } from '@codemirror/language';
import { languages } from '@codemirror/language-data';

/** All languages offered by @codemirror/language-data (100+, lazily loaded). */
export const LANGUAGES = languages;

const byName = (name: string) => languages.find((l) => l.name.toLowerCase() === name.toLowerCase()) ?? null;

/** Extra rules for config files that are common on servers. */
const SPECIAL: [RegExp, string][] = [
  [/(^|\/)\.(bashrc|bash_profile|bash_aliases|bash_logout|profile|zshrc|zprofile|zshenv|kshrc)$/, 'Shell'],
  [/(^|\/)(PKGBUILD|APKBUILD)$/, 'Shell'],
  [/(^|\/)\.env(\..+)?$/, 'Properties files'],
  [/(^|\/)nginx[^/]*\/.*\.conf$|(^|\/)nginx\.conf$|\/sites-(available|enabled)\//, 'Nginx'],
  [/\.(service|socket|timer|mount|target|path|network|netdev)$/, 'Properties files'],
  [/(^|\/)(sshd_config|ssh_config|config)$/, 'Properties files'],
  [/(^|\/)(crontab|fstab|hosts|sudoers)$/, 'Shell'],
  [/(^|\/)Jenkinsfile$/, 'Groovy'],
  [/(^|\/)(Caddyfile)$/, 'Nginx'],
  [/(^|\/)\.(gitconfig|gitmodules|editorconfig|npmrc)$/, 'Properties files'],
  [/(^|\/)\.(gitignore|dockerignore|npmignore)$/, 'Shell'],
  [/\.(conf|cfg|cnf)$/, 'Properties files'],
  [/\.log$/, 'Plain Text'],
];

export function detectLanguage(path: string, firstLine = ''): LanguageDescription | null {
  const name = path.split('/').pop() ?? path;
  for (const [re, lang] of SPECIAL) {
    if (re.test(path)) return byName(lang);
  }
  const match = LanguageDescription.matchFilename(languages, name);
  if (match) return match;
  // Shebang detection.
  const sheb = /^#!.*\b(bash|sh|zsh|python3?|node|ruby|perl|php|lua)\b/.exec(firstLine);
  if (sheb) {
    const map: Record<string, string> = { bash: 'Shell', sh: 'Shell', zsh: 'Shell', python: 'Python', python3: 'Python', node: 'JavaScript', ruby: 'Ruby', perl: 'Perl', php: 'PHP', lua: 'Lua' };
    return byName(map[sheb[1]]);
  }
  if (/^\s*[{[]/.test(firstLine)) return byName('JSON');
  if (/^<\?xml|^<!DOCTYPE html|^<html/i.test(firstLine)) return byName(/html/i.test(firstLine) ? 'HTML' : 'XML');
  return null;
}
