import { describe, expect, it } from "vitest";

import { destinationFolder, folderName, groupDestination } from "./transfer-destination.js";

const upload = (remotePath: string) => ({ direction: "upload" as const, localPath: "/Users/me/src/x", remotePath });
const download = (localPath: string) => ({ direction: "download" as const, localPath, remotePath: "/srv/x" });

describe("transfer destinations", () => {
  it("uses the side the file lands on", () => {
    expect(destinationFolder(upload("/srv/www/a.txt"))).toBe("/srv/www");
    expect(destinationFolder(download("/Users/me/Downloads/a.txt"))).toBe("/Users/me/Downloads");
    expect(folderName(destinationFolder(upload("/a.txt")))).toBe("/");
  });

  it("names the folder a folder transfer was put in, not one inside it", () => {
    expect(groupDestination("site", [upload("/srv/www/site/a"), upload("/srv/www/site/css/b")])).toBe("/srv/www");
    expect(groupDestination("site", [upload("/srv/www/site/css/b")])).toBe("/srv/www");
    expect(groupDestination("site", [upload("/site/a")])).toBe("/");
  });
});
