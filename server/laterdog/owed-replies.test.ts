import { describe, expect, it } from "vitest";

import { addressedTo, answersByName, OwedReplies, replyForTheRequest, teammateName } from "./owed-replies.ts";

const owing = (...requests: [requestId: string, from: string][]) => owingAmong([], [], ...requests);

const owingAmong = (dogs: string[], asking: string[], ...requests: [requestId: string, from: string][]) => {
  const replies = new OwedReplies({ dogs: () => dogs, asking: () => asking, startedFor: () => asking[0] });
  const got: [string, string][] = [];
  const messages: { id: string; text: string }[] = [];
  for (const [requestId, from] of requests) {
    replies.add({ requestId, threadId: "thread", from, answer: (text) => got.push([requestId, text]) });
  }
  const said = (text: string, threadId = "thread") => {
    const message = { id: `m${messages.length}`, text };
    messages.push(message);
    replies.said(threadId, text, () => message.id);
  };
  const forTheRequest = () => replyForTheRequest(messages, replies.turnEnded("thread"));
  return { replies, got, said, forTheRequest };
};

describe("a message addressed to the dog that asked", () => {
  it("is the answer without the address", () => {
    expect(addressedTo("@nextdoor biz here are the files", "nextdoor biz")).toBe("here are the files");
    expect(addressedTo("**@Nextdoor Biz**: **3 files** are ready", "nextdoor biz")).toBe("**3 files** are ready");
    expect(addressedTo("@biz,\nThe list is on a branch", "biz")).toBe("The list is on a branch");
    expect(addressedTo("**@biz:** done", "biz")).toBe("done");
    expect(addressedTo("@biz - here it is", "biz")).toBe("here it is");
  });

  it("keeps the dashes the answer itself starts with", () => {
    expect(addressedTo("@biz\n\n- one\n- two", "biz")).toBe("- one\n- two");
    expect(addressedTo("@biz -3.2% week over week", "biz")).toBe("-3.2% week over week");
    expect(addressedTo("@biz --force is what it needs", "biz")).toBe("--force is what it needs");
  });

  it("is not a mention further in, a longer name, or a bare address", () => {
    expect(addressedTo("I will tell @biz later", "biz")).toBeUndefined();
    expect(addressedTo("@bizarre results", "biz")).toBeUndefined();
    expect(addressedTo("@biz-ops passed", "biz")).toBeUndefined();
    expect(addressedTo("@biz", "biz")).toBeUndefined();
  });

  it("goes by the name the dog was shown", () => {
    expect(teammateName("Ops]\n[x")).toBe("Ops x");
    expect(teammateName(" ] ")).toBe("A teammate");
    expect(addressedTo("@C++ (dev) done", "C++ (dev)")).toBe("done");
  });
});

describe("one message that answers more than one dog", () => {
  it("is cut where a paragraph starts with another asking dog's name, and each part goes to its dog", () => {
    const { got, said } = owing(["q1", "biz"], ["q2", "ops"]);
    said("@biz the room is free Thursday.\n\nThe key is at the desk.\n\n@ops there are 42 chairs.");
    expect(got).toEqual([["q1", "the room is free Thursday.\n\nThe key is at the desk."], ["q2", "there are 42 chairs."]]);
  });

  it("is not cut at a name inside a paragraph, or at a dog that did not ask", () => {
    expect(answersByName("@biz done, and\n@ops saw it.\n\n@Scout will file the rest.", ["biz", "ops"], ["Scout"]))
      .toEqual([["biz", "done, and\n@ops saw it.\n\n@Scout will file the rest."]]);
  });

  it("matches the longest dog name, so a longer name is never read as a shorter one", () => {
    expect(answersByName("@Biz Ops the build passed", ["Biz"], ["Biz", "Biz Ops"])).toEqual([]);
    expect(answersByName("@Biz here they are.\n\n@Biz Ops can file them.", ["Biz"], ["Biz Ops"]))
      .toEqual([["biz", "here they are.\n\n@Biz Ops can file them."]]);
    expect(answersByName("@Biz here they are.\n\n@Biz Ops the build passed.", ["Biz", "Biz Ops"]))
      .toEqual([["biz", "here they are."], ["biz ops", "the build passed."]]);
  });

  it("cuts off the part for a dog whose question started the turn, though that dog is not waiting on a name", () => {
    const { got, said } = owingAmong([], ["ops"], ["q1", "biz"]);
    said("@biz here.\n\n@ops the build passed.");
    expect(got).toEqual([["q1", "here."]]);
  });

  it("still finds an asking dog named after a message that opens by naming another dog", () => {
    expect(answersByName("@Scout please file these.\n\n@biz they are on a branch.", ["biz"], ["Scout"]))
      .toEqual([["biz", "they are on a branch."]]);
  });

  it("takes nothing from a message that does not open with a name", () => {
    expect(answersByName("Done.\n\n@biz here", ["biz"])).toEqual([]);
  });

  it("takes a name alone on its paragraph as no answer", () => {
    expect(answersByName("@biz\n\n@ops here", ["biz", "ops"])).toEqual([["ops", "here"]]);
  });
});

describe("owed replies", () => {
  it("delivers an addressed message once, to the dog it names", () => {
    const { got, said } = owing(["q1", "biz"], ["q2", "ops"]);
    said("Checking my own work");
    said("@biz not this chat", "other");
    said("@ops the build passed");
    said("@ops and again");
    expect(got).toEqual([["q2", "the build passed"]]);
  });

  it("goes to the longer of two names that start alike", () => {
    const { got, said } = owing(["q1", "Biz"], ["q2", "Biz 2"]);
    said("@Biz 2 the export is ready");
    expect(got).toEqual([["q2", "the export is ready"]]);
  });

  it("answers the oldest of two questions from one dog first", () => {
    const { got, said } = owing(["q1", "biz"], ["q2", "biz"]);
    said("@biz first");
    said("@biz second");
    expect(got.map(([id]) => id)).toEqual(["q1", "q2"]);
  });

  it("gives nobody a message that names nobody", () => {
    const { got, said } = owing(["q1", "biz"]);
    said("Here they are");
    said("Ops: the build passed");
    expect(got).toEqual([]);
  });

  it("keeps words for an answered dog with a longer name away from a shorter one", () => {
    const { got, said } = owing(["q1", "Biz"], ["q2", "Biz 2"]);
    said("@Biz 2 the export is ready");
    said("@Biz 2 one more thing");
    expect(got).toEqual([["q2", "the export is ready"]]);
  });

  it("stops cutting at a dog's name once the turn that answered it has ended", () => {
    const { replies, got, said } = owing(["q1", "biz"], ["q2", "ops"]);
    said("@ops done");
    replies.turnEnded("thread");
    said("@biz here.\n\n@ops can file them.");
    expect(got).toEqual([["q2", "done"], ["q1", "here.\n\n@ops can file them."]]);
  });

  it("finds a dog whose name has since changed only in its capitals", () => {
    const { replies, got, said } = owing(["q1", "biz"]);
    replies.drop("q1");
    replies.add({ requestId: "q2", threadId: "thread", from: "Biz", answer: (text) => got.push(["q2", text]) });
    said("@Biz here");
    expect(got).toEqual([["q2", "here"]]);
  });
});

describe("the reply for the request a turn was working on", () => {
  it("is not the answer another dog was just given", () => {
    const { said, forTheRequest } = owingAmong([], ["scout"], ["q1", "biz"]);
    said("The archive is sorted.");
    said("@biz the room is free Thursday.");
    expect(forTheRequest()).toBe("The archive is sorted.");
  });

  it("is nothing at all when the turn only ever spoke to another dog", () => {
    const { said, forTheRequest } = owingAmong([], ["scout"], ["q1", "biz"]);
    said("@biz the room is free Thursday.");
    expect(forTheRequest()).toBeUndefined();
  });

  it("keeps its own part of a message that answers both", () => {
    const { got, said, forTheRequest } = owingAmong([], ["scout"], ["q1", "biz"]);
    said("@biz there are 42 chairs.\n\n@scout the archive is sorted.");
    expect(got).toEqual([["q1", "there are 42 chairs."]]);
    expect(forTheRequest()).toBe("@scout the archive is sorted.");
  });

  it("leaves out a later line for a dog already answered", () => {
    const { said, forTheRequest } = owingAmong([], ["scout"], ["q1", "biz"]);
    said("The archive is sorted.");
    said("@biz the room is free Thursday.");
    said("@biz and the key is at the desk.");
    expect(forTheRequest()).toBe("The archive is sorted.");
  });

  it("prefers the dog's own report over an answer to the same dog's second question", () => {
    const { said, forTheRequest } = owingAmong([], ["biz"], ["q1", "biz"]);
    said("The archive is sorted.");
    said("@biz the room is free Thursday.");
    expect(forTheRequest()).toBe("The archive is sorted.");
  });

  it("falls back to that answer when the same dog was told both in one message", () => {
    const { said, forTheRequest } = owingAmong([], ["biz"], ["q1", "biz"]);
    said("@biz both are done.");
    expect(forTheRequest()).toBe("@biz both are done.");
  });

  it("keeps a report addressed to the same dog after its question was answered", () => {
    const { said, forTheRequest } = owingAmong([], ["biz"], ["q1", "biz"]);
    said("@biz the room is free Thursday.");
    said("@biz the archive is sorted.");
    expect(forTheRequest()).toBe("@biz the archive is sorted.");
  });
});

describe("which messages are only answers", () => {
  const talk = () => {
    const replies = new OwedReplies({ dogs: () => ["Scout"], asking: () => [], startedFor: () => undefined });
    const got: string[] = [];
    const posted: (readonly string[] | undefined)[] = [];
    for (const [requestId, from] of [["r1", "Biz"], ["r2", "Ops"]] as const) {
      replies.add({ requestId, threadId: "thread", from, answer: () => got.push(requestId) });
    }
    const say = (text: string) => replies.said("thread", text, (answering) => {
      posted.push(answering?.map((reply) => reply.requestId));
      return `m${posted.length}`;
    });
    return { say, got, posted };
  };

  it("names the requests a message answers when nothing else is in it, and posts it before delivering", () => {
    const { say, got, posted } = talk();
    say("Sorting now.");
    say("Sorted.\n\n@Biz here it is");
    expect(got).toEqual([]);
    say("@Biz here it is.\n\n@Ops there are 42 chairs.");
    expect(posted).toEqual([undefined, undefined, ["r1", "r2"]]);
    expect(got).toEqual(["r1", "r2"]);
  });

  it("names none for a follow-up to a dog already answered", () => {
    const { say, posted } = talk();
    say("@Biz here it is");
    say("@Biz one more thing, and your export is ready");
    expect(posted).toEqual([["r1"], undefined]);
  });

  it("names none when the message also speaks to someone who did not ask", () => {
    const { say, posted } = talk();
    say("@Scout the archive is sorted.\n\n@Biz here it is");
    expect(posted).toEqual([undefined]);
  });
});
