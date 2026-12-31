/**
 * Remove old files, copy front-end ones.
 */

import childProcess from "node:child_process";
import fs from "fs-extra";

/**
 * Start
 */
void (async () => {
  try {
    // Remove current build
    await remove("./dist/");
    // Copy back-end files
    await exec("tsc --build tsconfig.prod.json", "./");
    // Verify production entrypoint exists to prevent deploy startup crashes
    if (!fs.existsSync("./dist/index.js")) {
      throw new Error(
        "Build Error: dist/index.js was not generated. Check compilerOptions.rootDir configuration!",
      );
    }
  } catch (err) {
    process.stderr.write(`${String(err)}\n`);
    process.exit(1);
  }
})();

/**
 * Remove file
 */
function remove(loc: string): Promise<void> {
  return new Promise((res, rej) => {
    fs.remove(loc, (err) => {
      return err ? rej(err) : res();
    });
  });
}

/**
 * Do command line command.
 */
function exec(cmd: string, loc: string): Promise<void> {
  return new Promise((res, rej) => {
    childProcess.exec(cmd, { cwd: loc }, (err, stdout, stderr) => {
      if (stdout) {
        process.stdout.write(stdout);
      }
      if (stderr) {
        process.stderr.write(stderr);
      }
      return err ? rej(err) : res();
    });
  });
}
