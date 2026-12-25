'use strict';

// A job's code, such as CLI-12, which a person does not need to read in a title. Names that only
// look like one (UTF-8, GPT-5) are part of what the title says.
const JOB_CODE = /\b(?!(?:UTF|GPT|SHA|AES|RSA|ISO|RFC|HTTP|TLS|COVID)-\d)[A-Z][A-Z0-9]{1,9}-\d+\b/g;

module.exports = { JOB_CODE };
