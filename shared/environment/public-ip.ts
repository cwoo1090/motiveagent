import ipaddr from "ipaddr.js";

export function isPublicAddress(value: string) {
  const address = ipaddr.parse(value);
  return (
    address.range() === "unicast" &&
    (!(address instanceof ipaddr.IPv6) ||
      address.match(ipaddr.IPv6.parse("2000::"), 3))
  );
}
