// Message digests for internalBinding('crypto'), from the Zig standard library. A hash handle is a
// heap object holding one algorithm's state; HMAC is composed from these by src/bindings/crypto.ts.
const std = @import("std");
const hash = std.crypto.hash;

const allocator = std.heap.c_allocator;

/// OpenSSL's names as Node reports them; the index is the algorithm id the binding passes back.
const Algorithm = enum(u32) {
    md5,
    sha1,
    sha224,
    sha256,
    sha384,
    sha512,
    @"sha512-224",
    @"sha512-256",
    @"sha3-224",
    @"sha3-256",
    @"sha3-384",
    @"sha3-512",
    shake128,
    shake256,
    blake2b512,
    blake2s256,
    @"md5-sha1",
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
        .md5 => hash.Md5,
        .sha1 => hash.Sha1,
        .sha224 => hash.sha2.Sha224,
        .sha256 => hash.sha2.Sha256,
        .sha384 => hash.sha2.Sha384,
        .sha512 => hash.sha2.Sha512,
        .@"sha512-224" => hash.sha2.Sha512_224,
        .@"sha512-256" => hash.sha2.Sha512_256,
        .@"sha3-224" => hash.sha3.Sha3_224,
        .@"sha3-256" => hash.sha3.Sha3_256,
        .@"sha3-384" => hash.sha3.Sha3_384,
        .@"sha3-512" => hash.sha3.Sha3_512,
        .shake128 => hash.sha3.Shake128,
        .shake256 => hash.sha3.Shake256,
        .blake2b512 => hash.blake2.Blake2b512,
        .blake2s256 => hash.blake2.Blake2s256,
        .@"md5-sha1" => Md5Sha1,
    };
}

fn isXof(comptime algorithm: Algorithm) bool {
    return algorithm == .shake128 or algorithm == .shake256;
}

/// OpenSSL's default output lengths for the XOFs: half their capacity.
fn defaultLength(comptime algorithm: Algorithm) u32 {
    return switch (algorithm) {
        .shake128 => 16,
        .shake256 => 32,
        else => Impl(algorithm).digest_length,
    };
}

const State = union(Algorithm) {
    md5: Impl(.md5),
    sha1: Impl(.sha1),
    sha224: Impl(.sha224),
    sha256: Impl(.sha256),
    sha384: Impl(.sha384),
    sha512: Impl(.sha512),
    @"sha512-224": Impl(.@"sha512-224"),
    @"sha512-256": Impl(.@"sha512-256"),
    @"sha3-224": Impl(.@"sha3-224"),
    @"sha3-256": Impl(.@"sha3-256"),
    @"sha3-384": Impl(.@"sha3-384"),
    @"sha3-512": Impl(.@"sha3-512"),
    shake128: Impl(.shake128),
    shake256: Impl(.shake256),
    blake2b512: Impl(.blake2b512),
    blake2s256: Impl(.blake2s256),
    @"md5-sha1": Impl(.@"md5-sha1"),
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

export fn hash_is_xof(id: u32) bool {
    return switch (@as(Algorithm, @enumFromInt(id))) {
        inline else => |algorithm| isXof(algorithm),
    };
}

export fn hash_digest_size(id: u32) u32 {
    return switch (@as(Algorithm, @enumFromInt(id))) {
        inline else => |algorithm| defaultLength(algorithm),
    };
}

export fn hash_block_size(id: u32) u32 {
    return switch (@as(Algorithm, @enumFromInt(id))) {
        inline else => |algorithm| Impl(algorithm).block_length,
    };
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

/// Writes the digest to `out`: `length` bytes for an XOF, the digest length for the rest.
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
