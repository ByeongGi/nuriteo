//! The floating-point instructions past F and D: Zfh, half precision, and Zfa. All are computed
//! in `soft`, in the mode asked for and with their flags.

use crate::Cpu;
use crate::soft::{DOUBLE, Format, HALF, NX, SINGLE};

/// The format an instruction's two bits name; there is no quad precision here.
fn format(bits: u32) -> Option<Format> {
    match bits & 3 {
        0 => Some(SINGLE),
        1 => Some(DOUBLE),
        2 => Some(HALF),
        _ => None,
    }
}

impl Cpu {
    /// OP-FP for an encoding outside F and D; false for one outside Zfh and Zfa too.
    #[cold]
    #[inline(never)]
    pub(crate) fn float_extra(&mut self, insn: u32) -> bool {
        self.extra(insn).is_some()
    }

    fn extra(&mut self, insn: u32) -> Option<()> {
        let rd = ((insn >> 7) & 31) as usize;
        let rs1 = ((insn >> 15) & 31) as usize;
        // A second operand, or which one of a family.
        let rs2 = (insn >> 20) & 31;
        let f3 = (insn >> 12) & 7;
        let of = format(insn >> 25)?;
        let (x, y) = (of.read(self.f[rs1]), of.read(self.f[rs2 as usize]));
        let (value, flags) = match insn >> 27 {
            0x00 => of.add(x, y, false, self.rounding(f3)?),
            0x01 => of.add(x, y, true, self.rounding(f3)?),
            0x02 => of.multiply(x, y, self.rounding(f3)?),
            0x03 => of.divide(x, y, self.rounding(f3)?),
            0x0b if rs2 == 0 => of.square_root(x, self.rounding(f3)?),
            0x04 => (of.with_sign(x, y, f3)?, 0),
            // fmin, fmax, fminm, fmaxm
            0x05 if f3 < 4 => of.extreme(x, y, f3 & 1 != 0, f3 & 2 != 0),
            // fround and froundnx
            0x08 if rs2 == 4 || rs2 == 5 => {
                let (value, flags) = of.integral(x, self.rounding(f3)?);
                (value, if rs2 == 4 { flags & !NX } else { flags })
            }
            0x08 if rs2 < 3 => {
                let from = format(rs2)?;
                if from == of {
                    return None;
                }
                from.convert(from.read(self.f[rs1]), of, self.rounding(f3)?)
            }
            0x1a if rs2 < 4 => of.of_integer(self.x[rs1], rs2, self.rounding(f3)?),
            0x1e if f3 == 0 && rs2 == 0 && of == HALF => (self.x[rs1] & 0xffff, 0),
            0x1e if f3 == 0 && rs2 == 1 => (of.constant(rs1), 0),
            operation => {
                let (value, flags) = match operation {
                    0x14 if f3 < 3 => {
                        let (value, flags) = of.compare(x, y, f3);
                        (u64::from(value), flags)
                    }
                    // fleq and fltq: as fle and flt, but a quiet NaN is no error.
                    0x14 if f3 == 4 || f3 == 5 => {
                        (u64::from(of.compare(x, y, f3 - 4).0), of.signals(x, y))
                    }
                    0x18 if rs2 < 4 => of.to_integer(x, rs2, self.rounding(f3)?),
                    0x18 if rs2 == 8 && f3 == 1 && of == DOUBLE => of.to_word_modulo(x),
                    // fmv.x.h: the register's low bits, whatever is above them.
                    0x1c if rs2 == 0 && f3 == 0 && of == HALF => {
                        (i64::from(self.f[rs1] as i16) as u64, 0)
                    }
                    0x1c if rs2 == 0 && f3 == 1 => (of.class(x), 0),
                    _ => return None,
                };
                self.fcsr |= flags;
                self.set(rd, value);
                return Some(());
            }
        };
        self.fcsr |= flags;
        self.f[rd] = of.boxed(value);
        Some(())
    }

    /// The fused multiplies of half precision; false for a reserved rounding mode.
    #[cold]
    #[inline(never)]
    pub(crate) fn fused_half(
        &mut self,
        insn: u32,
        negate_product: bool,
        negate_addend: bool,
    ) -> bool {
        const SIGN: u64 = 1 << 15;
        let Some(mode) = self.rounding((insn >> 12) & 7) else {
            return false;
        };
        let read = |field: u32| HALF.read(self.f[((insn >> field) & 31) as usize]);
        let x = read(15) ^ if negate_product { SIGN } else { 0 };
        let z = read(27) ^ if negate_addend { SIGN } else { 0 };
        let (value, flags) = HALF.fused(x, read(20), z, mode, true);
        self.fcsr |= flags;
        self.f[((insn >> 7) & 31) as usize] = HALF.boxed(value);
        true
    }
}
