{
  description = "Build XiangShan and debug it from the waveform with Chisdi";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      system = "x86_64-linux";
      pkgs = nixpkgs.legacyPackages.${system};
      jdk = pkgs.jdk21;

      # The version in XiangShan's .mill-version. nixpkgs has mill 1.x, which
      # cannot load XiangShan's 0.12 build.
      mill = pkgs.stdenvNoCC.mkDerivation (finalAttrs: {
        pname = "mill";
        version = "0.12.17";
        src = pkgs.fetchurl {
          url = "https://repo1.maven.org/maven2/com/lihaoyi/mill-dist/${finalAttrs.version}/mill-dist-${finalAttrs.version}.exe";
          hash = "sha256-3GF4viq2IPogziWwVlOPOWNJS1KszdjFFtfDIe5gNqs=";
        };
        nativeBuildInputs = [ pkgs.makeWrapper ];
        dontUnpack = true;
        # The executable is a launcher script followed by the jar it runs, so
        # it must be exec'ed under its own name, which makeWrapper does.
        installPhase = ''
          install -Dm555 $src $out/bin/.mill-wrapped
          makeWrapper $out/bin/.mill-wrapped $out/bin/mill \
            --prefix PATH : ${jdk}/bin --set-default JAVA_HOME ${jdk.home}
        '';
      });

      # circt-verilog-lsp-server and circt-firrtl-lsp-server, prebuilt by the
      # CIRCT fork's CI (verilog-lsp-connectivity branch). The CI replaces this
      # archive on every push to the branch; when the hash stops matching, run
      #   nix store prefetch-file <url>
      # and put the new hash here.
      circt-lsp-servers = pkgs.stdenv.mkDerivation {
        pname = "circt-lsp-servers";
        version = "702c6699b"; # COMMIT in the archive
        src = pkgs.fetchurl {
          url = "https://github.com/Emin017/circt/releases/download/verilog-lsp-server/circt-lsp-servers-linux-x64.tar.gz";
          hash = "sha256-D8W01nMpQFmTLmTVNMK5puuMC15pkAimjjjNFlgbmAs=";
        };
        # Built on Ubuntu with libstdc++ linked in; they need zlib and libgcc_s.
        nativeBuildInputs = [ pkgs.autoPatchelfHook ];
        buildInputs = [
          pkgs.zlib
          pkgs.stdenv.cc.cc.lib
        ];
        unpackPhase = "tar -xzf $src";
        installPhase = ''
          install -Dm755 -t $out/bin circt-verilog-lsp-server circt-firrtl-lsp-server
          install -Dm644 COMMIT $out/share/circt-lsp-servers/COMMIT
        '';
      };
    in
    {
      packages.${system} = {
        inherit mill circt-lsp-servers;
        default = circt-lsp-servers;
      };

      devShells.${system}.default = pkgs.mkShell {
        packages = [
          mill
          jdk
          circt-lsp-servers
          pkgs.verilator
          pkgs.gnumake
          pkgs.time # the Makefile runs `time -avp`, which needs GNU time
          pkgs.python3
          pkgs.git
          pkgs.dtc
        ];
        # Libraries the simulator links (difftest: -lsqlite3 -lz -lzstd).
        buildInputs = [
          pkgs.sqlite
          pkgs.zlib
          pkgs.zstd
        ];

        # Metals finds the JDK through JAVA_HOME; start VS Code from this shell.
        JAVA_HOME = jdk.home;

        shellHook = ''
          if [ -f build.mill ] && [ -d difftest ]; then
            export NOOP_HOME=$PWD
          fi
        '';
      };

      formatter.${system} = pkgs.nixfmt;
    };
}
