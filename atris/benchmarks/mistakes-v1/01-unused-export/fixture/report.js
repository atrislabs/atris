'use strict';

const MINUTE = 60;
const HOUR = 60 * MINUTE;

function pad(value) {
  return String(value).padStart(2, '0');
}

function splitDuration(seconds) {
  return {
    hours: Math.floor(seconds / HOUR),
    minutes: Math.floor((seconds % HOUR) / MINUTE),
    seconds: Math.floor(seconds % MINUTE),
  };
}

function formatDuration(seconds) {
  const parts = splitDuration(seconds);
  return `${parts.hours}:${pad(parts.minutes)}:${pad(parts.seconds)}`;
}

function report(jobs) {
  return jobs.map((job) => `${job.name} ${formatDuration(job.seconds)}`).join('\n');
}

module.exports = { report };
