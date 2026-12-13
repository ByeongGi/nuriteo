// Message digests for internalBinding('crypto'), from the Zig standard library: the ones that run
// faster here than OpenSSL's portable C in the same module (packages/node-layer/test/bench-digest.ts
// measures both). src/bindings/crypto.ts resolves names through OpenSSL and hashes with these when
// the digest is one of them. A hash handle is a heap object holding one algorithm's state.
const std = @import("std");
const hash = std.crypto.hash;

const allocator = std.heap.c_allocator;

/// Each digest's name as OpenSSL's EVP_MD_get0_name gives it; the index is the algorithm id the binding passes back.
const Algorithm = enum(u32) {
    MD5,
    SHA1,
    @"SHA3-224",
    @"SHA3-256",
    @"SHA3-384",
    @"SHA3-512",
    @"SHAKE-128",
    @"SHAKE-256",
    @"BLAKE2B-512",
    @"BLAKE2S-256",
    @"MD5-SHA1",
};

const Md5Sha1 = struct {
    md5: hash.Md5,
    sha1: hash.Sha1,

    pub const digest_length = hash.Md5.digest_length + hash.Sha1.digest_length;
    pub const block_length = hash.Md5.block_length;

    fn init(_: struct {}) Md5Sha1 {
        return .{ .md5 = hash.Md5.init(.{}), .sha1 = hash.Sha1.init(.{}) };
    }
    fn update(self: *Md5Sha1, bytes: []const u8) void {
        self.md5.update(bytes);
        self.sha1.update(bytes);
    }
    fn final(self: *Md5Sha1, out: *[digest_length]u8) void {
        self.md5.final(out[0..hash.Md5.digest_length]);
        self.sha1.final(out[hash.Md5.digest_length..]);
    }
};

fn Impl(comptime algorithm: Algorithm) type {
    return switch (algorithm) {
        .MD5 => hash.Md5,
        .SHA1 => hash.Sha1,
        .@"SHA3-224" => hash.sha3.Sha3_224,
        .@"SHA3-256" => hash.sha3.Sha3_256,
        .@"SHA3-384" => hash.sha3.Sha3_384,
        .@"SHA3-512" => hash.sha3.Sha3_512,
        .@"SHAKE-128" => hash.sha3.Shake128,
        .@"SHAKE-256" => hash.sha3.Shake256,
        .@"BLAKE2B-512" => hash.blake2.Blake2b512,
        .@"BLAKE2S-256" => hash.blake2.Blake2s256,
        .@"MD5-SHA1" => Md5Sha1,
    };
}

fn isXof(comptime algorithm: Algorithm) bool {
    return algorithm == .@"SHAKE-128" or algorithm == .@"SHAKE-256";
}

const State = union(Algorithm) {
    MD5: Impl(.MD5),
    SHA1: Impl(.SHA1),
    @"SHA3-224": Impl(.@"SHA3-224"),
    @"SHA3-256": Impl(.@"SHA3-256"),
    @"SHA3-384": Impl(.@"SHA3-384"),
    @"SHA3-512": Impl(.@"SHA3-512"),
    @"SHAKE-128": Impl(.@"SHAKE-128"),
    @"SHAKE-256": Impl(.@"SHAKE-256"),
    @"BLAKE2B-512": Impl(.@"BLAKE2B-512"),
    @"BLAKE2S-256": Impl(.@"BLAKE2S-256"),
    @"MD5-SHA1": Impl(.@"MD5-SHA1"),
};

const names = blk: {
    var all: []const u8 = "";
    for (std.meta.fields(Algorithm)) |field| all = all ++ field.name ++ "\x00";
    break :blk all;
};

export fn hash_names() [*]const u8 {
    return names.ptr;
}

export fn hash_names_len() u32 {
    return names.len;
}

export fn hash_new(id: u32) ?*State {
    const handle = allocator.create(State) catch return null;
    handle.* = switch (@as(Algorithm, @enumFromInt(id))) {
        inline else => |algorithm| @unionInit(State, @tagName(algorithm), Impl(algorithm).init(.{})),
    };
    return handle;
}

export fn hash_copy(handle: *const State) ?*State {
    const copy = allocator.create(State) catch return null;
    copy.* = handle.*;
    return copy;
}

export fn hash_update(handle: *State, data: [*]const u8, len: u32) void {
    switch (handle.*) {
        inline else => |*state| state.update(data[0..len]),
    }
}

/// Writes the digest to `out`: `length` bytes for an XOF, the digest length for the rest (the binding asks for no other).
export fn hash_digest(handle: *State, out: [*]u8, length: u32) void {
    switch (handle.*) {
        inline else => |*state, algorithm| {
            if (comptime isXof(algorithm)) {
                state.squeeze(out[0..length]);
            } else {
                state.final(out[0..Impl(algorithm).digest_length]);
            }
        },
    }
}

export fn hash_free(handle: *State) void {
    allocator.destroy(handle);
}
