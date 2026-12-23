import type { Case } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "create-list", script: "tar -cf x.tar a.txt dir && tar -tf x.tar | sort" },
  {
    name: "create-list-v",
    script: "tar --sort=name -cf x.tar dir a.txt link script.sh && tar -tvf x.tar --numeric-owner"
  },
  { name: "create-v", script: "tar --sort=name -cvf x.tar dir a.txt" },
  { name: "create-v-stdout", script: "tar --sort=name -cvf - dir > x.tar; tar -tf x.tar | sort", stderr: "exact" },
  { name: "create-vv", script: "tar --sort=name --numeric-owner -cvvf x.tar dir/sub a.txt" },
  {
    name: "roundtrip",
    script:
      "tar -cf x.tar dir a.txt link old.txt script.sh && mkdir out && tar -xf x.tar -C out && cd out && find . | sort && stat -c '%n %F %a %s %Y' a.txt link old.txt script.sh dir dir/* && cat dir/sub/deep.txt"
  },
  {
    name: "roundtrip-z",
    script: "tar -czf x.tgz dir && mkdir out && tar -xzf x.tgz -C out && find out | sort && cat out/dir/x.js"
  },
  { name: "auto-detect-gz", script: "tar -czf x.tgz dir && mkdir out && tar -xf x.tgz -C out && find out | sort" },
  { name: "gz-stdin-no-z", script: "tar -czf - a.txt | tar -tf -; echo status $?", stderr: "exact" },
  { name: "z-pipe", script: "tar -czf - a.txt dir | tar -xzvf - -C dir/empty | sort && find dir/empty | sort" },
  {
    name: "old-style",
    script: "tar cf x.tar a.txt && tar tvf x.tar --numeric-owner && mkdir o && tar xfC x.tar o && ls o"
  },
  { name: "bundled", script: "tar -cvzf x.tgz a.txt && tar -tzvf x.tgz --numeric-owner" },
  { name: "C-order", script: "tar -cf x.tar -C dir x.js -C sub deep.txt && tar -tf x.tar" },
  { name: "x-v", script: "tar -cf x.tar a.txt dir/sub && mkdir o && cd o && tar -xvf ../x.tar | sort" },
  { name: "x-O", script: "tar -cf x.tar a.txt b.txt && tar -xOf x.tar && tar -xOf x.tar b.txt" },
  { name: "x-member", script: "tar -cf x.tar a.txt dir && mkdir o && tar -xf x.tar -C o dir/sub && find o | sort" },
  { name: "x-member-missing", script: "tar -cf x.tar a.txt && tar -xf x.tar nope; echo status $?", stderr: "exact" },
  { name: "t-member", script: "tar -cf x.tar a.txt dir && tar -tf x.tar dir/sub | sort" },
  { name: "strip", script: "tar -cf x.tar dir && mkdir o && tar -xf x.tar -C o --strip-components=1 && find o | sort" },
  {
    name: "strip-2",
    script: "tar -cf x.tar dir && mkdir o && tar -xf x.tar -C o --strip-components 2 && find o | sort"
  },
  {
    name: "modes-umask",
    script:
      "chmod 777 a.txt && tar -cf x.tar a.txt && mkdir o && (umask 027; tar -xf x.tar -C o) && stat -c '%a' o/a.txt"
  },
  {
    name: "modes-p",
    script:
      "chmod 777 a.txt && tar -cf x.tar a.txt && mkdir o && (umask 027; tar -xpf x.tar -C o) && stat -c '%a' o/a.txt"
  },
  {
    name: "mtime",
    script:
      "tar -cf x.tar old.txt new.txt dir && mkdir o && tar -xf x.tar -C o && stat -c '%n %Y' o/old.txt o/new.txt o/dir o/dir/sub"
  },
  {
    name: "mtime-m",
    script:
      "tar -cf x.tar old.txt && mkdir o && tar -xmf x.tar -C o && test $(stat -c %Y o/old.txt) -gt 1700000000 && echo touched"
  },
  {
    name: "dir-mode",
    script: "chmod 700 dir/sub && tar -cf x.tar dir && mkdir o && tar -xf x.tar -C o && stat -c '%n %a' o/dir/sub"
  },
  {
    name: "readonly-dir",
    script:
      "tar -cf x.tar ro && mkdir o && tar -xf x.tar -C o && stat -c '%n %a' o/ro o/ro/locked.txt && cat o/ro/locked.txt"
  },
  {
    name: "symlinks",
    script:
      "tar -cf x.tar link dirlink broken && mkdir o && tar -xf x.tar -C o && stat -c '%F %N' o/link o/dirlink o/broken"
  },
  {
    name: "hardlink",
    script:
      "ln a.txt hard && tar -cf x.tar a.txt hard && tar -tvf x.tar --numeric-owner && mkdir o && tar -xf x.tar -C o && stat -c '%n %h' o/a.txt o/hard"
  },
  { name: "abs-create", script: "tar -cf x.tar $PWD/a.txt; echo status $?; tar -tf x.tar", stderr: "exact" },
  { name: "abs-P", script: 'tar -cPf x.tar $PWD/a.txt; tar -tf x.tar | sed "s#$PWD#PWD#"' },
  { name: "overwrite", script: "tar -cf x.tar a.txt && echo changed > a.txt && tar -xf x.tar && cat a.txt" },
  {
    name: "overwrite-symlink",
    script:
      "tar -cf x.tar a.txt && mv a.txt real && ln -s real a.txt && tar -xf x.tar && ls -l a.txt | cut -c1 && cat real"
  },
  {
    name: "keep-old",
    script: "tar -cf x.tar a.txt && echo changed > a.txt && tar -xkf x.tar; echo status $?; cat a.txt",
    stderr: "exact"
  },
  { name: "missing-archive", script: "tar -xf nope.tar; echo status $?", stderr: "exact" },
  { name: "missing-member-create", script: "tar -cf x.tar a.txt nope; echo status $?; tar -tf x.tar", stderr: "exact" },
  { name: "no-op", script: "tar -f x.tar; echo status $?", stderr: "exact" },
  { name: "empty-archive", script: "tar -cf x.tar; echo status $?", stderr: "exact" },
  {
    name: "long-name",
    script:
      "d=$(printf 'd%.0s' $(seq 1 80)); f=$(printf 'f%.0s' $(seq 1 90)); mkdir $d && echo deep > $d/$f && tar -cf x.tar $d && mkdir o && tar -xf x.tar -C o && cat o/$d/$f && tar -tf x.tar | wc -c"
  },
  {
    name: "long-link",
    script:
      "t=$(printf 't%.0s' $(seq 1 150)); ln -s $t ll && tar -cf x.tar ll && mkdir o && tar -xf x.tar -C o && readlink o/ll | wc -c"
  },
  {
    name: "unicode",
    script:
      "echo u > 'caf\u00e9 \u2603.txt' && tar -cf x.tar 'caf\u00e9 \u2603.txt' && tar -tf x.tar && mkdir o && tar -xf x.tar -C o && ls o"
  },
  {
    name: "binary",
    script: "tar -cf x.tar bin.dat && mkdir o && tar -xf x.tar -C o && cmp bin.dat o/bin.dat && echo same"
  },
  { name: "stdout-archive-size", script: "tar -cf - a.txt | wc -c" },
  { name: "file-archive-size", script: "tar -cf x.tar a.txt && stat -c %s x.tar" },
  { name: "t-v-dates", script: "tar --sort=name -cf x.tar old.txt new.txt && tar -tvf x.tar --numeric-owner" },
  { name: "numeric-owner", script: "tar -cf x.tar a.txt && tar -tvf x.tar --numeric-owner" },
  { name: "bzip2-missing", script: "tar -cjf x.tbz a.txt; echo status $?", stderr: "exact" },
  { name: "xz-missing", script: "tar -cf x.tar a.txt && tar -xJf x.tar; echo status $?", stderr: "exact" },
  {
    name: "gz-corrupt",
    script:
      "tar -czf x.tgz a.txt && { head -c 20 x.tgz; printf garbage; tail -c +28 x.tgz; } > y.tgz; tar -xzf y.tgz -O; echo status $?",
    stderr: "exact"
  },
  { name: "not-tar", script: "tar -tf a.txt; echo status $?", stderr: "exact" },
  { name: "exclude", script: "tar --exclude='*.js' -cf x.tar dir && tar -tf x.tar | sort" },
  {
    name: "fx-gnu-list",
    script: "tar -tvzf -",
    stdinBase64:
      "H4sIAAAAAAACA+3azW6CQBQF4Fn7FDTdM3OZv637+hJYSDFVMIBJ+/adMWliNaK0nVHD+TYsZGG8c+5lRopVy1lgwrFa+ytZLQ6v3xgprZSxRil/n1WCWKJZBLuuz9skYeS/xYBLnz+owtU/T/uPPnD9XWHP15+kq7/UipRR7lcWJKTMWCJQ/+Dy9bbKZ8uyz2cMpsfnv8rbgt0y//v+f5h/su72hGI0J/R/vl7V78Hnv7XXz3+iTFqWZKFrj/qzlKd8vmjqt0W4RXCQ/32tj65uMdCPteDqb/zz30vM+d82zeBSu/T5g+pvBJP3jvq/i3/IGTC6/0trjHD9P8ZCxPzn9R/wa+s/Zv+fKWkF9v9Tmf8ZqdP57+q/wPy///xv/kWEB324Vf0v7//10fyXViqc/8Xgn/1w8jft/LdN2PbrE64G8y+Pzn+E1oT8x9A2SP/k87+r064Km//B/V92mn9//ov8h/f8xJermnfVrHytmsQtBfSDqeW/2y2DvgOyz78QI/7/EWRw/hO1/kVZbkM9BY7e/xEZJdH/o9Tf1R0df7rKzbb/DPwG4C/e/7MG7/8BAAAAAAAAAAAAAAAAAAAAAAAAnPUF/K+58ABQAAA="
  },
  {
    name: "fx-gnu-extract",
    script:
      "tar -xzf - && find dir empty | sort && cat dir/a.txt dir/n*/m* && stat -c '%n %a %Y %h' dir/a.txt dir/hard dir/run.sh dir/ro.txt dir/sub dir && readlink dir/link dir/longlink | wc -c",
    stdinBase64:
      "H4sIAAAAAAACA+3azW6CQBQF4Fn7FDTdM3OZv637+hJYSDFVMIBJ+/adMWliNaK0nVHD+TYsZGG8c+5lRopVy1lgwrFa+ytZLQ6v3xgprZSxRil/n1WCWKJZBLuuz9skYeS/xYBLnz+owtU/T/uPPnD9XWHP15+kq7/UipRR7lcWJKTMWCJQ/+Dy9bbKZ8uyz2cMpsfnv8rbgt0y//v+f5h/su72hGI0J/R/vl7V78Hnv7XXz3+iTFqWZKFrj/qzlKd8vmjqt0W4RXCQ/32tj65uMdCPteDqb/zz30vM+d82zeBSu/T5g+pvBJP3jvq/i3/IGTC6/0trjHD9P8ZCxPzn9R/wa+s/Zv+fKWkF9v9Tmf8ZqdP57+q/wPy///xv/kWEB324Vf0v7//10fyXViqc/8Xgn/1w8jft/LdN2PbrE64G8y+Pzn+E1oT8x9A2SP/k87+r064Km//B/V92mn9//ov8h/f8xJermnfVrHytmsQtBfSDqeW/2y2DvgOyz78QI/7/EWRw/hO1/kVZbkM9BY7e/xEZJdH/o9Tf1R0df7rKzbb/DPwG4C/e/7MG7/8BAAAAAAAAAAAAAAAAAAAAAAAAnPUF/K+58ABQAAA="
  },
  {
    name: "fx-pax-list",
    script: "tar -tvzf -",
    stdinBase64:
      "H4sIAAAAAAACA+2azW6DMBCEOecpqHoPXv9g9dB7j30Fp6ASNQEERErfvjYSEkmVH5TYUcR8Fw7hQBjP7K5xtm6SyDPMopVyV9KKja8DEUklZapTKe19xDSjKFZRAHZtZxr7KOSe4gyXfh/+yHB9EjKrv1l2+86z/lbY0/qTsPoLJUmm0r1ColTwKGbQ3ztmUxdmsco7s4jA/HD+L0yTRY/0f5//Y/8Lbm+PKUQ4If+Tzbr88V7/tZ5Q/7kSOoq5b+2hf6//p9l/5CbLmzbZVOX33ZfDyP8Hr2gQn7P0WH9pl0u8D1n/Z5r/JGTsBK9NV7x3DwKtx2Pz34fpb8l/aQcAZvM/xNpD/iflDSTX6j9l/ucq1Qzz/1PoP2oetie4WP+5OtRfCMYJ9T9I/ZdvcV/7b14I27vgOn60A0/k/ys0vTz/H/tfcSGx/xcC1/vBb/P2f1P53WdxfpBn/S+O53+mCP4PQVPB/bP3/65ctoVf/5+d//h//7v9X/jfP68vyWpdJm2xyL+KKrZLAXkwN/+3u5XXMyC9/xmb8P2HZIr9n6D6Z3le++oCJ89/JEgK5H8Q/a3uSPz5km/r7tfzCcDp5/+Ipzj/BwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAnOQPL7UXFABQAAA="
  },
  {
    name: "fx-pax-extract",
    script: "tar -xzf - && find dir empty | sort && cat dir/n*/m* && stat -c '%n %a %Y' dir/a.txt dir/sub",
    stdinBase64:
      "H4sIAAAAAAACA+2azW6DMBCEOecpqHoPXv9g9dB7j30Fp6ASNQEERErfvjYSEkmVH5TYUcR8Fw7hQBjP7K5xtm6SyDPMopVyV9KKja8DEUklZapTKe19xDSjKFZRAHZtZxr7KOSe4gyXfh/+yHB9EjKrv1l2+86z/lbY0/qTsPoLJUmm0r1ColTwKGbQ3ztmUxdmsco7s4jA/HD+L0yTRY/0f5//Y/8Lbm+PKUQ4If+Tzbr88V7/tZ5Q/7kSOoq5b+2hf6//p9l/5CbLmzbZVOX33ZfDyP8Hr2gQn7P0WH9pl0u8D1n/Z5r/JGTsBK9NV7x3DwKtx2Pz34fpb8l/aQcAZvM/xNpD/iflDSTX6j9l/ucq1Qzz/1PoP2oetie4WP+5OtRfCMYJ9T9I/ZdvcV/7b14I27vgOn60A0/k/ys0vTz/H/tfcSGx/xcC1/vBb/P2f1P53WdxfpBn/S+O53+mCP4PQVPB/bP3/65ctoVf/5+d//h//7v9X/jfP68vyWpdJm2xyL+KKrZLAXkwN/+3u5XXMyC9/xmb8P2HZIr9n6D6Z3le++oCJ89/JEgK5H8Q/a3uSPz5km/r7tfzCcDp5/+Ipzj/BwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAnOQPL7UXFABQAAA="
  },
  {
    name: "fx-ustar-list",
    script: "tar -tvzf -",
    stdinBase64:
      "H4sIAAAAAAACA+3XTQrCMBAF4Kx7ip7AzjST5DyRFCoWKbWCx3f8QUSwxUUK2vdtAk0WKcO8JGk3VHEznkeTDykvch05OHod79gaFuuExQvpd2Zva1OSWcDpOMZBt8K6j6l1c/OPX3mOPyJ2fRuLbTPGwsD6JO3/42lbmcz9H4g+97/OsTgRHzQm3LX/xZMpHfp/sfqnpulzHQOz+U/urf5WjwPk/yL117oj+ded/93usM+e/yF8kf+1s8GUde6LKfr/Vv82Dil3/afzn97u/7bW5SWnBR4nK68/AAAAAAAAAAAAAAAA/JcLypbB4wAoAAA="
  },
  {
    name: "fx-ustar-x",
    script: "gzip -dc | tar -xvf - && cat dir/hard",
    stdinBase64:
      "H4sIAAAAAAACA+3XTQrCMBAF4Kx7ip7AzjST5DyRFCoWKbWCx3f8QUSwxUUK2vdtAk0WKcO8JGk3VHEznkeTDykvch05OHod79gaFuuExQvpd2Zva1OSWcDpOMZBt8K6j6l1c/OPX3mOPyJ2fRuLbTPGwsD6JO3/42lbmcz9H4g+97/OsTgRHzQm3LX/xZMpHfp/sfqnpulzHQOz+U/urf5WjwPk/yL117oj+ded/93usM+e/yF8kf+1s8GUde6LKfr/Vv82Dil3/afzn97u/7bW5SWnBR4nK68/AAAAAAAAAAAAAAAA/JcLypbB4wAoAAA="
  },
  {
    name: "fx-dotdot",
    script: "mkdir in && tar -xzf - -C in; echo status $?; find . -name escaped",
    stderr: "exact",
    stdinBase64:
      "H4sIAAAAAAACA+3OMQ7CMBBE0a05hU8Q1ng3Po9FXCBRRDHk/BiJgopUQYr0XzPFTDHDcK7tWuY6yW60G83eGbPrd364RE+aL9myu2jU5CZB5Q+e7VGWECT2G792W/1B1fV2PwkAAAAAAAAAAAAAAAAA4GheJA49HQAoAAA="
  },
  {
    name: "fx-absolute",
    script: "mkdir in && tar -xzf - -C in; echo status $?; find in | sort",
    stderr: "exact",
    stdinBase64:
      "H4sIAAAAAAACA+3OMQ5AQBSE4Vc7xd5g37LPnoeERKKyOD8ShYqKRPJ/zRQzxfimzb4fxk7eo7s6xiNDMr3mySRYpalMMZmJBq1Uxal8YMlzMzknYb9xt3vqf6pbh7EQAAAAAAAAAAAAAAAAAMDfbJaKdtkAKAAA"
  },
  {
    name: "fx-dotdot-inner",
    script: "mkdir in && tar -xzf - -C in; echo status $?; find . -name up",
    stderr: "exact",
    stdinBase64:
      "H4sIAAAAAAACA+3OMQqDQBCF4ak9xZ5AZzc7mfNYpAgKEXU9f1ZIYRWrBIT/48ErZor3Grq23VMm+RWt7jnvHd302B8m0W7qybObiUZNSSWo/EFZ1n4OQWKd8e3v7H5Rj+05NgIAAAAAAAAAAAAAAAAAuJo3fn8TVwAoAAA="
  },
  {
    name: "fx-through-symlink",
    script: "mkdir -p w/in && cd w && tar -xzf - -C in; echo status $?; find . | sort; stat -c '%F %N' in/x/esc",
    stderr: "exact",
    stdinBase64:
      "H4sIAAAAAAACA+3RwQrDIAyA4Zz3FD5BTawxzzM2aQuDQtXRx189DMYO7cnBaD6EHHIJ/quN6QZt4UZE6iRh/JxvQNyjOPHCDEgUkMG4rrPbm0tO0z02Oq6kfF2MAapX7Dja/6m19rd5XOYyjA37B+93+vN3f9cHMD/575P3j8/pcQGllFJn8wKhO4EeAAoAAA=="
  },
  {
    name: "fx-list-dotdot",
    script: "tar -tzf -; echo status $?",
    stderr: "exact",
    stdinBase64:
      "H4sIAAAAAAACA+3OMQ7CMBBE0a05hU8Q1ng3Po9FXCBRRDHk/BiJgopUQYr0XzPFTDHDcK7tWuY6yW60G83eGbPrd364RE+aL9myu2jU5CZB5Q+e7VGWECT2G792W/1B1fV2PwkAAAAAAAAAAAAAAAAA4GheJA49HQAoAAA="
  }
];
