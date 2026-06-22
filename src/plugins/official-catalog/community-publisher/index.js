const path = require('node:path');

const candidates = [
  '/app/dist/src/plugins/official/community-publisher',
  path.resolve(__dirname, '../../../../dist/src/plugins/official/community-publisher')
];

for (const candidate of candidates) {
  try {
    module.exports = require(candidate);
    return;
  } catch (error) {
    if (error && error.code !== 'MODULE_NOT_FOUND') {
      throw error;
    }
  }
}

module.exports = require(candidates[0]);
