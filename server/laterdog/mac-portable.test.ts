import { expect, it } from "vitest";
import * as portable from "./mac-portable.ts";

it("exports only the command portability predicate", () => {
  expect(Object.keys(portable)).toEqual(["runsElsewhere"]);
});

it.each([
  "pnpm test", "npm run test:unit tests/unit.test.ts", "yarn -C ../repo test src", "bun --dir ~/repo build",
  "pnpm --prefix ./repo typecheck", "pnpm --filter @scope/package lint", "pnpm run lint",
  "pnpm install --frozen-lockfile --prefer-offline", "npm ci --no-audit --no-fund", "yarn i", "bun install",
  "pnpm exec vitest run src", "npm exec jest tests", "yarn exec eslint src", "bun exec tsc --noEmit",
  "npx vitest run", "npx pytest -q tests", "python -m pytest -v", "python3 -m pytest -x tests",
  "vitest run tests", "jest", "eslint src index.ts", "tsc", "tsc -b", "pytest -q -v -x tests",
  "cargo build --release", "cargo test --workspace --all-targets", "cargo check", "cargo clippy",
  "go build ./cmd", "go test ./...", "ffmpeg -i in.mov out.mp4",
  "ffmpeg -an -i clips/in.mp4 -c:v libx264 -c:a aac -crf 22 clips/out.mp4",
  "ffmpeg -i in.mp4 -c:v copy -c:a copy out.mkv", "ffmpeg -i in.wav -c:a libopus out.webm",
  "ffmpeg -i in.mov -c:v libx265 out.mkv", "ffmpeg -i in.mov -c:v libvpx-vp9 out.webm", "ffmpeg -i in.wav -c:a libmp3lame out.mp3",
  "blender -b shot.blend -a", "blender --background shots/scene.blend -f 12",
  "/Applications/Blender.app/Contents/MacOS/Blender -b scene.blend -f 1",
  "cd ~/repo && pnpm install && pnpm test && pnpm build",
  "pnpm test 2>&1", "pnpm test | tail -40", "cd app && pnpm test 2>&1 | tail -n 5", "pnpm typecheck | head -50",
  "pnpm build 2>&1 | tail -20 && pnpm test 2>&1 | tail -n40", "pnpm lint | head", "ffmpeg -i in.mov out.mp4 2>&1 | tail -3",
  "pnpm test 2>&1|tail -40", "pnpm test |& tail -20", "pnpm test 2>&1 | tail -n +5", "pnpm test; echo $?",
  'pnpm test 2>&1 | tail -20; echo "exit=$?"', "pnpm test 2>&1 | grep FAIL", 'pnpm test | grep -E "FAIL|Tests" | tail -20',
  "pnpm test > out.log", "pnpm test 2> err.log", "pnpm test > out.log 2>&1", "pnpm test 2>&1 > out.log",
  "pnpm test | head -5 > out.log", "pnpm build > /tmp/build.log 2>&1; echo $?", "set -o pipefail && pnpm test 2>&1 | tail -40",
  "set -euo pipefail; pnpm install && pnpm build > /dev/null",
])("allows exactly the known local work: %s", command => {
  expect(portable.runsElsewhere(command)).toBe(true);
});

it.each([
  "", " ", "cd ~/repo", "cd ~/repo && cd src", "pnpm test &&", "&& pnpm test", "pnpm test &", "pnpm test; pnpm build",
  "pnpm test\n", "pnpm\ttest", "pnpm test\r", "pnpm test\nrm file", "'pnpm' test", '"pnpm" test',
  "AWS_PROFILE=sample pnpm test", "KUBECONFIG=sample pnpm test", "DATABASE_URL=sample pnpm test", "STRIPE_SK=sample pnpm test",
  "docker build --output=type=registry .", "npm run build -- --deploy", "pnpm build -p always",
  "git show HEAD:file > file && pnpm test", "pnpm test | tee -a ~/.zshrc", "npm install --location=global",
  "ffmpeg -i in.mov -c:a aac_at out.mp4", "pnpm test test_keychain.test.ts", "pnpm test Library/test.ts",
  "pnpm test ios/unit.ts", "pnpm build macos", "nice pnpm test", "env pnpm test", "heavy.sh pnpm test",
  "pnpm --dir test", "pnpm --dir -bad test", "pnpm -C repo --filter other test", "pnpm run install",
  "pnpm install --global", "pnpm install package", "pnpm ci --otp 1", "pnpm run build args", "pnpm run lint --fix",
  "pnpm test --watch", "pnpm test:integration", "pnpm exec playwright test", "pnpm dlx vitest run",
  "npx -y vitest run", "npx jest --watch", "vitest", "vitest run --update", "eslint", "eslint --fix src",
  "tsc --watch", "tsc --noEmit -b", "pytest --collect-only", "python3 -m unittest", "python3 test.py", "python3.12 -m pytest",
  "cargo test --features sign-in", "go test -race ./...", "ffmpeg -i in.mp4", "ffmpeg out.mp4", "ffmpeg -i in.mp4 -i two.mp4 out.mp4",
  "ffmpeg -i in.mp4 out.mp4 -an", "ffmpeg -i /tmp/in.mp4 out.mp4", "ffmpeg -i in.mp4 -crf x out.mp4",
  "ffmpeg -i in.mov -vf scale out.mp4", "ffmpeg -i in.mp4 -c:v h264_videotoolbox out.mp4",
  "ffmpeg -i in.mp4 -f flv out.mp4", "blender -b scene.blend", "blender -b /tmp/scene.blend -a",
  "blender -b scene.blend -P script.py", "blender -b scene.blend -f x", "blender -b scene.blend -a extra",
  "/other/Blender.app/Contents/MacOS/Blender -b scene.blend -a", '"/Applications/Blender.app/Contents/MacOS/Blender" -b scene.blend -a',
  "/Applications/Blender.app/Contents/MacOS/Blender -b keychain.blend -a", "make", "node --test", "pnpm test 2>&1 | tee out.log",
  "pnpm test | tail -f app.log", "pnpm test | tail -40 ~/.zshrc",
  "pnpm test | tail -40 | pbcopy", "pnpm test || tail -5", "git push 2>&1 | tail -5",
  "pnpm test > ~/.zshrc", "pnpm test > ../notes.txt", "pnpm test > config.json", "pnpm test 2>&1 | grep FAIL ~/.zshrc",
  "pnpm test | grep -f patterns.txt", 'pnpm test | grep "$HOME"', "pnpm test; echo $? > ~/.zshrc", "pnpm test; echo $(rm x)",
  "set -o pipefail", "set -a && pnpm test", "echo $?",
])("keeps unknown or machine-specific work on the Mac: %s", command => {
  expect(portable.runsElsewhere(command)).toBe(false);
});

it.each(["/Users/member/Library/project", "/Users/member/ios/project", "/Applications/Example.app", "~/keychain/project"])("keeps the working folder's Mac dependency: %s", cwd => {
  expect(portable.runsElsewhere("pnpm test", cwd)).toBe(false);
});
