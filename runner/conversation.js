'use strict';

// The conversation of a run, as the model is sent it.
//
// Every request sends all of it, so it must not grow by a page with every step.
// What can go out of date (a page listing, a picture, text read from a page or a
// file, a listing of the folder) is shown whole only while it holds; then its
// message is cut back to a line, and the conversation grows by a line per step.

function createConversation(system) {
  const messages = [{ role: 'system', content: system }];
  let whole = [];   // what is shown whole: { message, short, kind, of, part, url, turn }
  let turn = 0;

  const cutBack = (stale) => {
    for (const entry of stale) entry.message.content = entry.short;
    whole = whole.filter(entry => !stale.includes(entry));
  };

  return {
    messages,

    // Words from the runner or the user. When the message before is one of
    // theirs too (the opening, a screenshot, the reminder to call a tool) they
    // are added to it: some servers refuse two user messages in a row. Returns
    // what takes them out again.
    say(text) {
      const last = messages.at(-1);
      if (last.role !== 'user') {
        const message = { role: 'user', content: text };
        messages.push(message);
        return () => { messages.splice(messages.indexOf(message), 1); };
      }
      if (Array.isArray(last.content)) {
        const part = { type: 'text', text };
        last.content.push(part);
        return () => { last.content.splice(last.content.indexOf(part), 1); };
      }
      const before = last.content;
      last.content = `${before}\n\n${text}`;
      return () => { last.content = before; };
    },

    // A message that is cut back to `short` once it is out of date:
    //   kind   what it shows: page, picture, text, file, folder
    //   of     which one, and `part` which part of it (files)
    //   url    the page it is of, if it goes when the browser leaves that page
    show(message, short, { kind, of, part, url }) {
      messages.push(message);
      whole.push({ message, short, kind, of, part, url, turn });
    },

    // Once a turn, before the model is asked: cut back what is out of date.
    // That is what a newer one of its kind has replaced, and what is of a page
    // the browser has left (`here` is where it is now). A page listing goes at
    // once; the others stay until the model has seen them, so that two files
    // read in one reply are both there for the next.
    //
    // A long file is read in parts, and the parts of the newest file do not push
    // each other out. (They did: only the newest read was kept, so reading the
    // second part of a long report cut the first back, the model read the first
    // again, which cut the second back, and so on: 84 reads back and forth in
    // one run.)
    tidy(here) {
      turn++;
      cutBack(whole.filter((entry, i) => {
        if (entry.kind !== 'page' && entry.turn >= turn - 1) return false;
        const newer = whole.slice(i + 1).filter(next => next.kind === entry.kind);
        return newer.some(next => next.of === entry.of && next.part === entry.part)
          || (newer.length > 0 && newer.at(-1).of !== entry.of)
          || Boolean(entry.url && here && entry.url !== here);
      }));
    },

    // A file that was written anew is no longer what was read of it.
    forget(file) { cutBack(whole.filter(entry => entry.kind === 'file' && entry.of === file)); },
  };
}

module.exports = { createConversation };
