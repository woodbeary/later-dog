# Link previews

Start the isolated fake-engine server:

```sh
node --experimental-strip-types scripts/verify-link-previews.ts
```

It prints the fixture's `url`. Point a renderer at it:

```sh
LATERDOG_DEV_API_URL=<url> pnpm exec vite --host 127.0.0.1 --port 5296 --strictPort
```

Open the app, skip the tour, and open the dog named **Links**. Its persisted
reply links later.dog, Wikipedia and a picture. Ctrl-C closes the fixture.

## What to check

- The reply ends with a card for each of the first two pages it links: the
  site, the page's title, its description and its picture when it has one.
  Clicking a card opens the page.
- The picture link gets no card, and neither do links inside code.
- The fixture's server fetches the pages itself through `GET /api/link-preview`,
  so this needs a network. It reads only `https` pages on public addresses: a
  name that resolves to a private or local address is never contacted, and each
  redirect is checked again (`server/laterdog/link-preview.test.ts`).
- The home owns each answer. It reads a dog's reply's links as the reply lands,
  keeps what each page shows (or that it shows nothing) in `link-previews.json`
  in its data folder, and sends every reply with `linkPreviews`: the answer for
  each link it has read, keyed as the reply writes the link. An answer it learns
  after the reply went out reaches every open app in a `link.previews` frame, so
  a chat that was open elsewhere holds it too. Open the same chat in a second
  browser profile, or reload: the cards are drawn from the first frame, a link
  with no preview takes no room, and no `GET /api/link-preview` goes out for a
  link the reply already answers (`server/laterdog/link-preview-messages.test.ts`,
  `src/state/link-previews-learned.test.ts`, `src/components/LinkPreviewCard.test.ts`).
