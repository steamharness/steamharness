// .m is also Objective-C. Never register a blanket editor association for it.
export function looksLikeMatlab(source: string): boolean {
  if (/^\s*(?:#(?:include|import)|@(?:interface|implementation|protocol|import|end)\b)/m.test(source)) return false;
  return /^\s*(?:function\s+(?:\[[^\]]*\]|\w+)|classdef\s+\w+|%%|(?:clear(?:vars)?|clc|close all)\s*[;\n])/m.test(source)
    || /^\s*%/m.test(source) && /^\s*(?:\w+\s*=|(?:plot|figure|disp|load|subplot)\s*\()/m.test(source);
}
