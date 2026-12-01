import assert from "node:assert/strict";

// Bun standalone executables are tens of MiB. Reject header-sized stubs even
// if their tables claim no data beyond the first page.
export function checkExecutableSize(size: number): void {
  assert(size >= 4096, "Executable is smaller than 4096 bytes");
}

export async function header(path: string, start: number, length: number): Promise<Buffer> {
  const bytes = Buffer.from(
    await Bun.file(path)
      .slice(start, start + length)
      .arrayBuffer()
  );
  assert.equal(bytes.length, length, `Truncated header: ${path}`);
  return bytes;
}

function checkRange(offset: bigint, length: bigint, size: number, description: string): void {
  assert(offset + length <= BigInt(size), `${description} exceeds file size`);
}

export async function verifyElf(path: string, size: number): Promise<void> {
  checkExecutableSize(size);
  const elf = await header(path, 0, 64);
  assert.equal(elf.subarray(0, 6).toString("hex"), "7f454c460201", "Expected 64-bit LE ELF");
  assert.equal(elf.readUInt16LE(18), 0x3e, "Expected x86-64 ELF");
  assert.equal(elf.readUInt16LE(52), elf.length, "Invalid ELF header size");

  const programOffset = elf.readBigUInt64LE(32);
  const sectionOffset = elf.readBigUInt64LE(40);
  const programSize = elf.readUInt16LE(54);
  const programCount = elf.readUInt16LE(56);
  const sectionSize = elf.readUInt16LE(58);
  const sectionCount = elf.readUInt16LE(60);
  assert(
    programOffset >= BigInt(elf.length) &&
      programSize === 56 &&
      programCount > 0 &&
      programCount !== 0xffff,
    "Invalid ELF program table"
  );
  assert(
    sectionOffset >= BigInt(elf.length) && sectionSize === 64 && sectionCount > 0,
    "Invalid ELF section table"
  );
  checkRange(programOffset, BigInt(programSize * programCount), size, "ELF program table");
  checkRange(sectionOffset, BigInt(sectionSize * sectionCount), size, "ELF section table");

  const programs = await header(path, Number(programOffset), programSize * programCount);
  let hasLoad = false;
  for (let i = 0; i < programCount; i++) {
    const entry = i * programSize;
    const type = programs.readUInt32LE(entry);
    if (type === 0) continue; // PT_NULL has no defined file range.
    const offset = programs.readBigUInt64LE(entry + 8);
    const length = programs.readBigUInt64LE(entry + 32);
    checkRange(offset, length, size, `ELF segment ${i} file range`);
    if (type === 1 && length > 0n) hasLoad = true; // PT_LOAD
  }
  assert(hasLoad, "ELF has no file-backed load segment");

  const sections = await header(path, Number(sectionOffset), sectionSize * sectionCount);
  for (let i = 0; i < sectionCount; i++) {
    const entry = i * sectionSize;
    const type = sections.readUInt32LE(entry + 4);
    if (type === 0 || type === 8) continue; // SHT_NULL and SHT_NOBITS have no file data.
    const offset = sections.readBigUInt64LE(entry + 24);
    const length = sections.readBigUInt64LE(entry + 32);
    checkRange(offset, length, size, `ELF section ${i} file range`);
  }
}

export async function verifyPe(path: string, size: number): Promise<void> {
  checkExecutableSize(size);
  const dos = await header(path, 0, 64);
  assert.equal(dos.toString("ascii", 0, 2), "MZ", "Expected a Windows executable");
  const peOffset = dos.readUInt32LE(60);
  assert(peOffset >= dos.length, "Invalid PE header offset");
  checkRange(BigInt(peOffset), 24n, size, "PE signature and COFF header");
  const pe = await header(path, peOffset, 24);
  assert.equal(pe.subarray(0, 6).toString("hex"), "504500006486", "Expected x64 PE executable");
  const sectionCount = pe.readUInt16LE(6);
  assert(sectionCount > 0 && sectionCount <= 96, "Invalid PE section count");

  const optionalOffset = peOffset + pe.length;
  const optionalSize = pe.readUInt16LE(20);
  assert(optionalSize >= 112, "Truncated PE32+ optional header");
  const sectionOffset = optionalOffset + optionalSize;
  const sectionSize = 40;
  const tableSize = sectionSize * sectionCount;
  checkRange(BigInt(sectionOffset), BigInt(tableSize), size, "PE section table");
  const optional = await header(path, optionalOffset, optionalSize);
  assert.equal(optional.readUInt16LE(0), 0x20b, "Expected PE32+ optional header");
  const headersSize = optional.readUInt32LE(60);
  assert(
    headersSize >= sectionOffset + tableSize && headersSize <= size,
    "Invalid PE SizeOfHeaders"
  );

  const sections = await header(path, sectionOffset, tableSize);
  let hasFileData = false;
  for (let i = 0; i < sectionCount; i++) {
    const entry = i * sectionSize;
    // PE images have no COFF relocation or line-number tables in their sections.
    assert(
      sections.subarray(entry + 24, entry + 36).every((byte) => byte === 0),
      `Unexpected COFF relocation or line-number data in PE section ${i}`
    );
    const length = sections.readUInt32LE(entry + 16);
    if (length === 0) continue;
    const offset = sections.readUInt32LE(entry + 20);
    assert(offset >= headersSize, `Invalid PE section ${i} raw data offset`);
    checkRange(BigInt(offset), BigInt(length), size, `PE section ${i} raw data range`);
    hasFileData = true;
  }
  assert(hasFileData, "PE has no file-backed section");
}
