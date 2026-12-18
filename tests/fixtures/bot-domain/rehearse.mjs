import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

// Replay the frozen fixture and the two migrations from the same historical tree.
// The fixture itself refuses anything except an empty, named disposable database.
const revision = '1a4d112b8132678620c5b013c3405ffde20053fa';
const historical = path => execFileSync('git', ['show', revision + ':' + path], { encoding: 'utf8' });
const fixture = historical('tests/fixtures/bot-domain/rehearse.sql');
const includes = /^\\i (prisma\/migrations\/\w+\/migration.sql)$/gm;
assert.equal([...fixture.matchAll(includes)].length, 2);
const sql = fixture.replace(includes, (_, path) => historical(path));
execFileSync('psql', ['-X', '-v', 'ON_ERROR_STOP=1'], { input: sql, stdio: ['pipe', 'inherit', 'inherit'] });
