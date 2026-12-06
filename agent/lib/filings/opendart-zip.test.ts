import { expect, it } from "vitest";
import { decodeDartText } from "./opendart-zip";

const document = (tag: string, bytes: number[]) =>
  Buffer.concat([
    Buffer.from('<?xml version="1.0" encoding="utf-8"?><' + tag + ">"),
    Buffer.from(bytes),
    Buffer.from("</DOCUMENT>"),
  ]);
it("decodes mislabeled MS949 only inside an original DART XML envelope", () => {
  const dart =
    'DOCUMENT xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="dart3.xsd"';
  expect(decodeDartText(document(dart, [0xbb, 0xef, 0xbc, 0xba]))).toContain(
    "삼성"
  );
  expect(() => decodeDartText(document("other", [0xbb, 0xef]))).toThrow(
    "unsupported encoding"
  );
  expect(() => decodeDartText(document(dart, [0xff]))).toThrow(
    /encoded|encoding/iu
  );
});
