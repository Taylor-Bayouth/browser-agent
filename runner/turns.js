'use strict';

// Runs take turns. There is one mouse and one keyboard, and two runs that use
// them at once would type into each other's pages. Inside one program that is
// easy; but a job can be on the clock in one terminal while a goal is typed into
// another, so the turns are kept in a folder they all know.
//
// Every run puts a file there when it wants to start, named by the time, with its
// process in it, and takes it away when it has ended. The oldest one goes. So a
// goal typed while a job goes on comes after the row that is being worked on, not
// after all of them.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { setTimeout: sleep } = require('timers/promises');
const { writerOf } = require('./files');

const LOOK_MS = 500;               // how often a run that waits looks whether it is its turn
const SETTLE_MS = 50;              // two that come at the same moment can both see the other's file after this

let count = 0;

// Resolves when it is this run's turn, to what ends it. Throws when `signal` is
// aborted before.
async function takeTurn({ signal, log }) {
  const dir = path.join(os.homedir(), '.browser-agent', 'turns');
  fs.mkdirSync(dir, { recursive: true });
  const mine = path.join(dir, `${Date.now()}-${process.pid}-${++count}`);
  fs.writeFileSync(mine, String(process.pid));
  const leave = () => fs.rmSync(mine, { force: true });
  try {
    await sleep(SETTLE_MS, null, { signal });
    for (let told = false; ; told = true) {
      let ahead = null;
      for (const file of fs.readdirSync(dir).sort().map(name => path.join(dir, name))) {
        if (file >= mine) break;
        if (writerOf(file)) { ahead = file; break; }
        fs.rmSync(file, { force: true });   // left by a program that was cut off
      }
      if (!ahead) return leave;
      if (!told) log(`waiting for another run to end (process ${writerOf(ahead)}): they take turns, because there is one mouse. If that is not a run, delete ${ahead}`);
      await sleep(LOOK_MS, null, { signal });
    }
  } catch (err) { leave(); throw err; }
}

module.exports = { takeTurn };
