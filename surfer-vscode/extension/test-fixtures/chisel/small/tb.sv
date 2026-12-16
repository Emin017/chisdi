module tb;
  reg clock = 0, reset = 1;
  reg [7:0] cnt = 0;
  always #1 clock = ~clock;
  always @(posedge clock) cnt <= cnt + 1;
  Top dut (.clock(clock), .reset(reset), .in_0_x(cnt), .in_0_y(8'h3), .in_1_x(8'h5), .in_1_y(cnt ^ 8'h55), .out());
  initial begin
    $dumpfile("wave.fst"); $dumpvars(0, tb);
    #4 reset = 0;
    #40 $finish;
  end
endmodule
